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

module.exports = { freeDevicePlace };
