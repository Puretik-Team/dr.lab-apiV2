// Gives each existing staff account its own subscription, so it pays for itself. Lists only, unless --apply.
//   node scripts/giveStaffOwnSubscription.js --until 2027-01-31 [--apply] [--limit 20]
// --until: staff of a subscribed lab can work until this day (UTC) without paying, so nobody is locked at once.
const { accountHolder, ownLabFor } = require("../helper/ownLab");
const { subscriptionState } = require("../helper/subscription");

async function giveStaffOwnSubscription({ prisma, until, apply = false, limit = Infinity, log = console.log }) {
  const [plans, labs, users] = await Promise.all([
    prisma.plan.findMany({ where: { type: { in: ["FREE", "SUBSCRIPTION"] } } }),
    prisma.client.findMany({ select: { id: true, phone: true, expiredAt: true, Plan: { select: { type: true } } } }),
    prisma.user.findMany({
      select: { id: true, name: true, phone: true, role: true, code: true, platform: true, clientId: true, homeClientId: true },
    }),
  ]);
  const plan = (type) => plans.find((p) => p.type === type);
  if (!plan("FREE") || !plan("SUBSCRIPTION")) throw new Error("The FREE and SUBSCRIPTION plans must both exist");

  const labById = new Map(labs.map((lab) => [lab.id, lab]));
  const homeOf = (user) => user.homeClientId || user.clientId;
  const byHome = new Map();
  for (const user of users) byHome.set(homeOf(user), [...(byHome.get(homeOf(user)) || []), user]);

  const staff = users
    .filter((user) => accountHolder(labById.get(homeOf(user)), byHome.get(homeOf(user)))?.id !== user.id)
    .slice(0, limit);

  for (const user of staff) {
    const covered = subscriptionState(labById.get(user.clientId)) === "active";
    if (apply) {
      await prisma.$transaction(async (tx) => {
        const own = await ownLabFor(
          tx,
          user,
          covered ? { plan: plan("SUBSCRIPTION"), expiredAt: until } : { plan: plan("FREE") }
        );
        await tx.user.update({ where: { id: user.id }, data: { homeClientId: own.id } });
      });
    }
    log(`${apply ? "done" : "would change"}: user ${user.id} in lab ${user.clientId}, ${covered ? `subscribed until ${until.toISOString()}` : "free"}`);
  }
  log(`${staff.length} account(s)${apply ? " changed" : " (dry run, nothing changed; add --apply)"}`);
}

module.exports = { giveStaffOwnSubscription };

if (require.main === module) {
  require("dotenv").config();
  const option = (name) => {
    const at = process.argv.indexOf(name);
    return at > -1 ? process.argv[at + 1] : undefined;
  };
  const day = option("--until");
  const until = new Date(/^\d{4}-\d{2}-\d{2}$/.test(day || "") ? `${day}T23:59:59Z` : NaN);
  const limit = process.argv.includes("--limit") ? Number(option("--limit")) : undefined;
  if (!(until > new Date())) {
    console.error("--until needs a future day, like 2027-01-31");
    process.exit(1);
  }
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
    console.error("--limit needs a positive number");
    process.exit(1);
  }
  const prisma = require("../prisma/prismaClient");
  giveStaffOwnSubscription({ prisma, until, apply: process.argv.includes("--apply"), limit })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
