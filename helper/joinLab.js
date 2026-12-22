const prisma = require("../prisma/prismaClient");
const { accountHolder } = require("./ownLab");
const { subscriptionState } = require("./subscription");
const { syncMaxDevicesToUserCount } = require("./syncMaxDevices");
const { freeDevicePlace } = require("./devicePlace");

/** Does this account pay for itself? Staff counted under someone else's lab do not. */
async function hasOwnSubscription(user) {
  const homeId = user.homeClientId || user.clientId;
  const [home, users] = await Promise.all([
    prisma.client.findUnique({ where: { id: homeId }, include: { Plan: true } }),
    prisma.user.findMany({ where: { homeClientId: homeId } }),
  ]);
  if (!home || subscriptionState(home) !== "active") return false;
  return accountHolder(home, users.some((u) => u.id === user.id) ? users : [...users, user])?.id === user.id;
}

/**
 * Two accounts may share a lab only when both are subscribed (the full version counts).
 * Returns why this account may not join `lab` (with its Plan), or null when it may.
 */
async function whyCannotJoin(user, lab) {
  if (user.homeClientId === lab.id) return null; // going back to its own lab
  const others = await prisma.user.count({ where: { clientId: lab.id, id: { not: user.id } } });
  if (others === 0) return null;
  if (subscriptionState(lab) !== "active") return "This lab needs an active subscription before users can be added to it";
  if (!(await hasOwnSubscription(user))) return "This user needs their own active subscription before joining a lab";
  return null;
}

/** After an account moved: its PC no longer takes a place in the old lab, and both labs' places are recounted. */
async function afterMove(user, newClientId) {
  await freeDevicePlace({ clientId: user.clientId, machineId: user.device });
  await Promise.all([syncMaxDevicesToUserCount(user.clientId), syncMaxDevicesToUserCount(newClientId)]);
}

module.exports = { whyCannotJoin, afterMove };
