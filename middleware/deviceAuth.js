const prisma = require("../prisma/prismaClient");
const { loadAccess } = require("../helper/accountAccess");

// Runs AFTER clientAuth. Sync routes only — never retrofit onto legacy
// endpoints, whose tokens have no deviceId. Enforces per-request device
// revocation to compensate for 1-year JWTs.
const deviceAuth = async (req, res, next) => {
  try {
    const deviceId = req.user?.deviceId;
    if (!deviceId) {
      return res
        .status(403)
        .json({ error: "SYNC_NOT_ENABLED", message: "Re-login required for sync." });
    }

    const device = await prisma.device.findUnique({
      where: { id: parseInt(deviceId) },
      include: { Client: { select: { syncEnabled: true, active: true } } },
    });

    if (!device || device.clientId !== parseInt(req.user.clientId)) {
      return res.status(401).json({ error: "DEVICE_NOT_FOUND" });
    }
    if (device.revokedAt) {
      return res.status(401).json({ error: "DEVICE_REVOKED" });
    }
    // 402, never 401: the app disarms sync on 401, and unsynced changes must stay queued until renewal.
    const { access, reason, canSync } = await loadAccess(req.user);
    if (access === "blocked") {
      return res
        .status(402)
        .json({ error: "Your subscription has ended", code: "SUBSCRIPTION_EXPIRED", reason });
    }
    // The account may work, but the lab it works in is free or has ended.
    if (!canSync) {
      return res.status(402).json({ error: "Sync needs a subscription for this lab too", code: "PLAN_REQUIRED" });
    }
    if (!device.Client.syncEnabled || !device.Client.active) {
      return res.status(403).json({ error: "SYNC_NOT_ENABLED" });
    }
    // Sync is between computers: nothing is sent or received until the lab has a second one signed in.
    // Not 401, so the app keeps its changes queued.
    const computers = await prisma.device.count({ where: { clientId: device.clientId, revokedAt: null } });
    if (computers < 2) {
      return res.status(409).json({ error: "Sync starts when a second computer signs in", code: "SECOND_DEVICE_NEEDED" });
    }

    // Throttled lastSeen update — once per 5 minutes is plenty.
    if (!device.lastSeenAt || Date.now() - device.lastSeenAt.getTime() > 5 * 60 * 1000) {
      await prisma.device.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });
    }

    req.device = device;
    next();
  } catch (error) {
    console.error("Error in deviceAuth:", error);
    res.status(500).json({ error: "Device verification failed" });
  }
};

module.exports = deviceAuth;
