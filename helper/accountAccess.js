const prisma = require("../prisma/prismaClient");
const { accessFor, canSync, accessDates } = require("./subscription");
const { isOwner } = require("./payments");

const LAB_FIELDS = { id: true, active: true, expiredAt: true, phone: true, Plan: true };
const findLab = (id) => prisma.client.findUnique({ where: { id }, select: LAB_FIELDS });

/**
 * What the account behind a token may do and whose subscription it pays. Read from the database on each
 * request, not from the token: tokens last a year, and a renewal must take effect at once.
 * `lab` is the lab the token acts on; `ownLab` is the account's own lab, only when it was moved into another.
 */
async function loadAccess(reqUser) {
  const clientId = Number(reqUser.clientId);
  const [lab, user, accounts] = await Promise.all([
    findLab(clientId),
    reqUser.isLegacyToken
      ? null
      : prisma.user.findUnique({
          where: { id: Number(reqUser.id) },
          select: { homeClientId: true, role: true, phone: true },
        }),
    prisma.user.count({ where: { clientId } }),
  ]);
  const shared = accounts > 1;
  const moved = !!user?.homeClientId && user.homeClientId !== clientId;
  const ownLab = moved ? await findLab(user.homeClientId) : null;
  const billingLab = moved ? ownLab : lab;
  // Each account pays for its own lab. Staff have the operator role there too, so the lab's phone counts as well.
  const canPay =
    (!!user && billingLab?.phone === user.phone) || (moved ? user.role === "owner" : await isOwner(reqUser));

  // Only a guest in someone else's lab, or staff, can leave: an owner has no other lab to go back to.
  const ownsThisLab = !moved && (!user || user.role === "owner" || lab?.phone === user.phone);

  return {
    canLeaveLab: !ownsThisLab,
    lab,
    ownLab,
    billingLab,
    ...accessFor({ lab, ownLab, shared }),
    canSync: canSync({ lab, ownLab }),
    ...accessDates({ lab, ownLab, shared }),
    billingClientId: moved ? user.homeClientId : clientId,
    canPay,
    // Show any renew / upgrade button? Whoever pays, unless that lab already owns the full version.
    canRenew: canPay && !!billingLab && billingLab.Plan?.type !== "PAID",
  };
}

module.exports = { loadAccess };
