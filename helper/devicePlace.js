const prisma = require("../prisma/prismaClient");

/**
 * Frees the place a PC takes in a synced lab, by its device id or its machine id.
 * The row is removed, not revoked: a revoked PC could not sign in again. A PC revoked by the lab stays revoked.
 */
async function freeDevicePlace({ clientId, deviceId, machineId, userId }) {
  if (!deviceId && !machineId && !userId) return;
  await prisma.device.deleteMany({
    where: { clientId: Number(clientId), revokedAt: null, ...(deviceId ? { id: Number(deviceId) } : userId ? { userId: Number(userId) } : { machineId }) },
  });
}

/** True when this user holds a place in the lab on another PC. One user works on one PC at a time. */
async function signedInElsewhere(client, machineId, user) {
  const held = [{ userId: user.id }];
  // Places taken before the user was recorded on them: go by the PC the user last signed in on.
  if (user.device && user.device !== machineId) held.push({ machineId: user.device, userId: null });
  const other = await prisma.device.findFirst({
    where: { clientId: client.id, revokedAt: null, machineId: { not: machineId }, OR: held },
  });
  return !!other;
}

const SIGNED_IN_ELSEWHERE = {
  error: "This account is signed in on another computer. Sign out there first.",
  code: "SIGNED_IN_ELSEWHERE",
};

/**
 * Gives a PC its place in a synced lab. Returns { device }, or { error: "revoked" | "elsewhere" | "limit" }.
 */
async function takeDevicePlace(client, machineId, user) {
  const existing = await prisma.device.findUnique({
    where: { clientId_machineId: { clientId: client.id, machineId } },
  });
  if (existing?.revokedAt) return { error: "revoked" };
  if (await signedInElsewhere(client, machineId, user)) return { error: "elsewhere" };
  if (!existing) {
    const taken = await prisma.device.count({ where: { clientId: client.id, revokedAt: null } });
    if (taken >= client.maxDevices) return { error: "limit" };
  }
  const device = await prisma.device.upsert({
    where: { clientId_machineId: { clientId: client.id, machineId } },
    create: { clientId: client.id, machineId, platform: client.platform, userId: user.id, lastSeenAt: new Date() },
    update: { userId: user.id, lastSeenAt: new Date() },
  });
  return { device };
}

module.exports = { freeDevicePlace, takeDevicePlace, signedInElsewhere, SIGNED_IN_ELSEWHERE };
