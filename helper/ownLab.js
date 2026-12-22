// Every account has a lab of its own (User.homeClientId): it holds the account's subscription and payments,
// also while the account works in someone else's lab.

/** The account a lab belongs to: the one with the lab's phone, else its first owner. Undefined if there is none. */
function accountHolder(lab, users) {
  return (
    users.find((u) => u.phone === lab.phone) ||
    users.filter((u) => u.role === "owner").sort((a, b) => a.id - b.id)[0]
  );
}

/** The lab with this account's phone, created when there is none. `plan` is a Plan row. */
async function ownLabFor(db, { name, phone, code, platform }, { plan, expiredAt = null }) {
  const existing = await db.client.findUnique({ where: { phone } });
  if (existing) return existing;
  return db.client.create({
    data: { name, phone, code, platform, planId: plan.id, expiredAt, syncEnabled: plan.type !== "FREE" },
  });
}

module.exports = { accountHolder, ownLabFor };
