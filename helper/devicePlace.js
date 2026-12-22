const prisma = require("../prisma/prismaClient");

/**
 * Frees the place a PC takes in a synced lab, by its device id or its machine id.
 * The row is removed, not revoked: a revoked PC could not sign in again. A PC revoked by the lab stays revoked.
 */
async function freeDevicePlace({ clientId, deviceId, machineId }) {
  if (!deviceId && !machineId) return;
  await prisma.device.deleteMany({
    where: { clientId: Number(clientId), revokedAt: null, ...(deviceId ? { id: Number(deviceId) } : { machineId }) },
  });
}

/**
 * Gives a PC its place in a synced lab. Returns { device }, or { error: "revoked" | "limit" } when it can't have one.
 */
async function takeDevicePlace(client, machineId) {
  const existing = await prisma.device.findUnique({
    where: { clientId_machineId: { clientId: client.id, machineId } },
  });
  if (existing?.revokedAt) return { error: "revoked" };
  if (!existing) {
    const taken = await prisma.device.count({ where: { clientId: client.id, revokedAt: null } });
    if (taken >= client.maxDevices) return { error: "limit" };
  }
  const device = await prisma.device.upsert({
    where: { clientId_machineId: { clientId: client.id, machineId } },
    create: { clientId: client.id, machineId, platform: client.platform, lastSeenAt: new Date() },
    update: { lastSeenAt: new Date() },
  });
  return { device };
}

module.exports = { freeDevicePlace, takeDevicePlace };
