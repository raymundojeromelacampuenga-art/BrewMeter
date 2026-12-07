const express = require("express");
const cors = require("cors");
const QRCode = require("qrcode");
const crypto = require("crypto");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ==========================================
// ROUTER CONFIGURATION (TP-Link Omada / OpenWrt)
// ==========================================
const ROUTER_CONFIG = {
  mode: process.env.ROUTER_MODE || "SIMULATION", // 'OMADA' | 'OPENWRT' | 'SIMULATION'
  omadaUrl: process.env.OMADA_URL || "https://192.168.0.1:8043",
  omadaControllerId: process.env.OMADA_CID || "your-controller-id",
  omadaSite: process.env.OMADA_SITE || "Default",
  omadaApiToken: process.env.OMADA_TOKEN || "your-omada-openapi-token",
  publicBaseUrl: process.env.PUBLIC_URL || "http://localhost:3000", // Set to your ngrok/localtunnel/Vercel URL
};

// In-memory store (swap with PostgreSQL on Render for production)
const receipts = new Map();

// Helper: Calculate Wi-Fi minutes from PHP spend
function calculateTier(totalPhp) {
  if (totalPhp >= 400)
    return { tier: "Power Study", minutes: 300, maxDevices: 2 };
  if (totalPhp >= 250)
    return { tier: "Focus Session", minutes: 180, maxDevices: 1 };
  if (totalPhp >= 150)
    return { tier: "Quick Brew", minutes: 90, maxDevices: 1 };
  return { tier: "Below Minimum", minutes: 15, maxDevices: 1 };
}

// Helper: Authorize MAC address on physical Wi-Fi router
async function authorizeMacOnRouter(clientMac, minutes, apMac = "") {
  if (ROUTER_CONFIG.mode === "OMADA") {
    // TP-Link Omada OpenAPI External Portal Auth
    const endpoint = `${ROUTER_CONFIG.omadaUrl}/openapi/v1/${ROUTER_CONFIG.omadaControllerId}/sites/${ROUTER_CONFIG.omadaSite}/cmd/hotspot/authorize`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `AccessToken=${ROUTER_CONFIG.omadaApiToken}`,
      },
      body: JSON.stringify({
        clientMac,
        apMac,
        time: minutes * 60, // Omada expects seconds
        authType: 4, // External Portal Auth
      }),
    });
    return res.json();
  }

  if (ROUTER_CONFIG.mode === "OPENWRT") {
    // OpenWrt openNDS / nodogsplash local auth hook
    console.log(`[OpenWrt] Authorizing MAC ${clientMac} for ${minutes} mins`);
    return { status: "authorized", clientMac, minutes };
  }

  // Simulation mode for testing without router hardware
  console.log(
    `[SIMULATION] Wi-Fi Unlocked -> MAC: ${clientMac || "DEMO-PHONE"} | Duration: ${minutes} mins`,
  );
  return { status: "simulated_ok", clientMac, minutes };
}

// 1. BARISTA POS: Create order & generate scannable QR code
app.post("/api/orders", async (req, res) => {
  const { items = [], totalPhp = 250, tableNo = "T-04" } = req.body;
  const token = "BM-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  const plan = calculateTier(totalPhp);

  const receipt = {
    token,
    tableNo,
    items,
    totalPhp,
    ...plan,
    claimedDevices: [],
    expiresAt: null,
    createdAt: new Date().toISOString(),
  };
  receipts.set(token, receipt);

  // Build real URL that phone camera will open
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const protocol = req.headers["x-forwarded-proto"] || req.protocol;
  const scanUrl = `${protocol}://${host}/connect?token=${token}`;

  const qrDataUrl = await QRCode.toDataURL(scanUrl, {
    width: 240,
    margin: 2,
    errorCorrectionLevel: "M",
  });

  res.json({ receipt, scanUrl, qrDataUrl });
});

// 2. GUEST QR SCAN: Validate receipt token & unlock router Wi-Fi
app.get("/connect", async (req, res) => {
  const {
    token,
    clientMac = "PHONE-" + Date.now().toString().slice(-4),
    apMac = "",
  } = req.query;
  const receipt = receipts.get(token);

  if (!receipt) {
    return res
      .status(404)
      .send("<h2>Invalid or expired BrewMeter receipt QR code.</h2>");
  }

  // Enforce device limit per receipt
  if (!receipt.claimedDevices.includes(clientMac)) {
    if (receipt.claimedDevices.length >= receipt.maxDevices) {
      return res
        .status(403)
        .send(
          "<h2>Device limit reached for this receipt. Order a snack to unlock another device!</h2>",
        );
    }
    receipt.claimedDevices.push(clientMac);
  }

  // Start timer on first scan
  if (!receipt.expiresAt) {
    receipt.expiresAt = Date.now() + receipt.minutes * 60 * 1000;
  }

  const remainingMinutes = Math.max(
    1,
    Math.ceil((receipt.expiresAt - Date.now()) / 60000),
  );

  // Send authorization command to physical Wi-Fi router
  await authorizeMacOnRouter(clientMac, remainingMinutes, apMac);

  // Redirect phone to the BrewMeter Captive Portal UI with live session params
  res.redirect(
    `/?token=${token}&mac=${encodeURIComponent(clientMac)}&mins=${remainingMinutes}&table=${receipt.tableNo}`,
  );
});

// 3. IN-SEAT REORDER: Extend Wi-Fi duration on router when guest buys a snack
app.post("/api/reorder", async (req, res) => {
  const { token, itemName, pricePhp, bonusMinutes = 60, clientMac } = req.body;
  const receipt = receipts.get(token);

  if (!receipt) return res.status(404).json({ error: "Session not found" });

  receipt.totalPhp += pricePhp;
  receipt.expiresAt =
    Math.max(Date.now(), receipt.expiresAt) + bonusMinutes * 60 * 1000;
  const newRemainingMinutes = Math.ceil(
    (receipt.expiresAt - Date.now()) / 60000,
  );

  // Re-authorize MAC on router with extended time
  await authorizeMacOnRouter(
    clientMac || receipt.claimedDevices[0],
    newRemainingMinutes,
  );

  res.json({
    ok: true,
    addedItem: itemName,
    newRemainingMinutes,
    newTotalPhp: receipt.totalPhp,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`BrewMeter Server running on http://localhost:${PORT}`);
});
