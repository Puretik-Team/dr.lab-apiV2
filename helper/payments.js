const crypto = require("crypto");
const dayjs = require("dayjs");
const prisma = require("../prisma/prismaClient");
const { LINK_TTL_MS, createLink, linkStatus, invalidateLink, invalidateIfPending } = require("./wayl");

/** One JSON line per payment step (grep "payment_event"). Ids, amounts and states only: never a phone, token, link url or secret. */
function logPayment(stage, fields = {}) {
  try {
    console.log(JSON.stringify({ event: "payment_event", timestamp: new Date().toISOString(), stage, ...fields }));
  } catch {
    // logging must never break a payment
  }
}

/* Online plan renewal (Wayl). Two steps, both safe to repeat:
 *
 *   startPayment(clientId, planId, origin) → a Payment row ("pending") + a Wayl link to open.
 *   settlePayment(reference)               → asks Wayl; once paid, applies the plan exactly once
 *                                            (planId + an UPDATE invoice; SUBSCRIPTION: expiredAt + one
 *                                            month; PAID: the full system, bought once, no expiry).
 *
 * settlePayment is called by the webhook, by the return page and by the app's status poll —
 * whichever comes first; the others find it already done.
 */

/** Wayl's minimum charge (IQD). */
const MIN_AMOUNT = 1000;
/** Each SUBSCRIPTION payment buys one month. (PAID is the full system, bought once: no months.) */
const MONTHS = 1;

/**
 * Where one more month of subscription takes this lab: a subscription still running gets it added on top of
 * the days left (from = its current end date); nothing running (FREE, expired, no date) starts today
 * (from = null). The one rule for both the renewal itself and the date the app shows before paying.
 */
function nextExpiry(client, now = dayjs()) {
  const running =
    client?.Plan?.type === "SUBSCRIPTION" && client.expiredAt && dayjs(client.expiredAt).isAfter(now);
  return {
    from: running ? client.expiredAt : null,
    until: (running ? dayjs(client.expiredAt) : now).add(MONTHS, "month").toDate(),
  };
}

/**
 * Plans this lab can buy online: active, not FREE, priced at or above the gateway minimum.
 * A lab that already owns the full system (PAID) has nothing left to buy. A lab that has ever been
 * invoiced for a monthly subscription is not offered the one-time full system: it renews monthly.
 * Subscription plans carry { from, until } (see nextExpiry) for the app to show.
 */
async function payablePlans(clientId) {
  const client = await prisma.client.findUnique({
    where: { id: clientId },
    select: { expiredAt: true, Plan: { select: { type: true } } },
  });
  if (!client) return [];
  if (client.Plan?.type === "PAID") {
    // Nothing to buy — and no link left open from before it owned the full system.
    closeOpenAttempts(clientId).catch((e) => console.error("[payments] could not close open links", clientId, e));
    return [];
  }
  const subscribedBefore = await prisma.invoice.findFirst({
    where: { clientId, Plan: { type: "SUBSCRIPTION" } },
    select: { id: true },
  });
  const types = subscribedBefore ? ["SUBSCRIPTION"] : ["SUBSCRIPTION", "PAID"];
  const plans = await prisma.plan.findMany({
    where: { Active: true, type: { in: types }, price: { gte: MIN_AMOUNT } },
    select: { id: true, name: true, type: true, price: true, printLimit: true },
    orderBy: { price: "asc" },
  });
  const next = nextExpiry(client);
  return plans.map((p) => (p.type === "SUBSCRIPTION" ? { ...p, ...next } : p));
}

/**
 * Only the lab's owner pays. Read from the database (not the token, which keeps the role it was issued
 * with). Legacy tokens (before staff accounts existed) are the owner, as everywhere else.
 */
async function isOwner(user) {
  if (user.isLegacyToken) return true;
  const u = await prisma.user.findUnique({
    where: { id: Number(user.id) },
    select: { role: true, clientId: true },
  });
  return !!u && u.role === "owner" && u.clientId === Number(user.clientId);
}

/** Should the app show this person a way to renew / upgrade? Owner of a lab that doesn't own the full system. */
async function canRenew(user) {
  const client = await prisma.client.findUnique({
    where: { id: Number(user.clientId) },
    select: { Plan: { select: { type: true } } },
  });
  if (!client || client.Plan?.type === "PAID") return false;
  return isOwner(user);
}

/** Thrown inside the renewal when the lab already owns the full system. */
class AlreadyOwned extends Error {}
/** The note on such a payment ("error": paid, nothing applied) — how the screens tell it from a failure. */
const ALREADY_OWNED_NOTE = "Paid after the lab already owned the full system — plan left unchanged";
const isAlreadyOwned = (payment) => payment?.note === ALREADY_OWNED_NOTE;

/** An earlier link could not be closed on Wayl, so no new one is made (it could be paid too). */
class StillOpen extends Error {
  constructor() {
    super("An earlier payment link is still open");
    this.code = "STILL_OPEN";
  }
}

/** The lab already owns the full system: there is nothing left to pay for. */
class OwnsFull extends Error {
  constructor() {
    super("The lab already owns the full system");
    this.code = "OWNS_FULL";
  }
}

/** A paid payment whose renewal failed keeps being retried (webhook retries, app polls) for this long after
 *  the first failure — a database blip heals by itself — before it is left as "error" for the team. */
const RETRY_FOR_MS = 60 * 60 * 1000;

/** Any id for our advisory locks, so they can't collide with someone else's. */
const LOCK_NS = 7351;

/**
 * The one moment two pay requests of the same lab (two PCs, a double click) must not overlap: deciding
 * whether a new attempt may be made, and reserving its row. Held for milliseconds under a per-lab Postgres
 * advisory lock (works across API processes) — never while waiting on Wayl, so it can't tie up the
 * database connections other requests need.
 * Returns { existing } (that plan's link is already open: hand it back) or { created } (our new row). An
 * attempt still being made by an overlapping request — whatever the plan — is refused (StillOpen).
 */
function reserveAttempt(clientId, plan) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS}::int, ${clientId}::int)`;
      const live = (
        await tx.payment.findMany({ where: { clientId, status: "pending" }, orderBy: { createdAt: "desc" } })
      ).filter(
        (r) =>
          Date.now() - new Date(r.createdAt).getTime() < LINK_TTL_MS + 5 * 60 * 1000 &&
          (r.url || beingMade(r)) // a link that was never made (a crash mid-request) is closed separately
      );
      const same = live.find(
        (r) =>
          r.url &&
          r.planId === plan.id &&
          r.amount === plan.price &&
          Date.now() - new Date(r.createdAt).getTime() < REUSE_FOR_MS
      );
      if (same) return { existing: same };
      // Another attempt is still open — being made right now by an overlapping request (any plan), or
      // another plan's: one at a time.
      if (live.length) throw new StillOpen();
      const reference = `dl-${clientId}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
      return {
        created: await tx.payment.create({ data: { clientId, planId: plan.id, reference, amount: plan.price } }),
      };
    },
    { maxWait: 5_000, timeout: 10_000 }
  );
}

const reuse = (r) => ({ reference: r.reference, url: r.url, amount: r.amount, reused: true });

/** A reserved attempt whose link is still being made by another request (it gets one within seconds). */
const MAKING_MS = 2 * 60 * 1000;
const beingMade = (r) => r.status === "pending" && !r.url && Date.now() - new Date(r.createdAt).getTime() < MAKING_MS;

/** Wayl links live an hour; one is reused only while it has a good while left. */
const REUSE_FOR_MS = 50 * 60 * 1000;
/** Attempts younger than this are checked with Wayl before a new one is made. */
const RECENT_MS = 2 * 60 * 60 * 1000;

/**
 * Returns { reference, url, amount, reused } — or { alreadyPaid: true, reference } when a recent attempt
 * turns out to be paid already. Guards against paying twice: an earlier attempt (even one the payer
 * cancelled a second too late) that went through is reported instead of charging again, pressing pay
 * twice (or on two PCs) gets the same open link back, not a second one, and no new link is made while an
 * older one could still be paid (StillOpen). Cancelled attempts are never reused.
 */
async function startPayment(clientId, planId, origin) {
  // A lab that owns the full system can never pay again: refuse before anything else, and close any link
  // it still has open from before (an admin upgrade, a full-system purchase on another PC).
  const owner = await prisma.client.findUnique({ where: { id: clientId }, select: { Plan: { select: { type: true } } } });
  if (owner?.Plan?.type === "PAID") {
    await closeOpenAttempts(clientId);
    throw new OwnsFull();
  }

  const recent = await prisma.payment.findMany({
    where: {
      clientId,
      status: { in: ["pending", "cancelled"] },
      createdAt: { gte: new Date(Date.now() - RECENT_MS) },
    },
    orderBy: { createdAt: "desc" },
  });
  // All checked with Wayl at once, not one after another.
  const statuses = await Promise.all(
    recent.map((r) =>
      settlePayment(r.reference, clientId).catch((e) => {
        console.error("[payments] could not check", r.reference, e.message); // treat as pending
        return r.status;
      })
    )
  );
  const paid = recent.find((r, i) => statuses[i] === "paid" || statuses[i] === "error");
  if (paid) return { alreadyPaid: true, reference: paid.reference };
  recent.forEach((r, i) => (r.status = statuses[i]));

  const plan = (await payablePlans(clientId)).find((p) => p.id === Number(planId));
  if (!plan) throw new Error("bad plan");

  // Same plan, its link already open on Wayl, fresh enough: hand back that link instead of making another.
  // (One still being made by an overlapping request has no link yet: refused below as still open.)
  const open = recent.find(
    (r) =>
      r.status === "pending" &&
      r.url &&
      r.planId === plan.id &&
      r.amount === plan.price &&
      Date.now() - new Date(r.createdAt).getTime() < REUSE_FOR_MS
  );
  if (open) {
    logPayment("link_reused", { clientId, reference: open.reference, planId: open.planId, amount: open.amount });
    return reuse(open);
  }
  if (recent.some(beingMade)) throw new StillOpen();

  // Any other link still open (another plan, or too old to reuse) is closed on Wayl first, so only one
  // attempt can ever be paid. One that can't be closed blocks the new link: better "try again in a
  // minute" than two links the payer could both pay.
  const closing = recent.filter((r) => r.status === "pending");
  const closed = await Promise.all(closing.map((r) => closeAttempt(r.reference, "Replaced by a new attempt")));
  const paidMeanwhile = closing.find((r, i) => closed[i] === "paid" || closed[i] === "error");
  if (paidMeanwhile) return { alreadyPaid: true, reference: paidMeanwhile.reference };
  if (closed.includes("open")) throw new StillOpen();

  // Reserve the new attempt (a short lock: a request that overlapped with this one either gets this
  // attempt's link or is refused — never a second link).
  const reserved = await reserveAttempt(clientId, plan);
  if (reserved.existing) return reuse(reserved.existing);
  const payment = reserved.created;
  const reference = payment.reference;

  const client = await prisma.client.findUnique({
    where: { id: clientId },
    select: { labName: true, name: true },
  });

  try {
    const link = await createLink({
      referenceId: reference,
      total: plan.price,
      label: `Dr.Lab — ${plan.type === "PAID" ? "النسخة الكاملة (دفعة واحدة)" : "اشتراك شهر واحد"} — ${client?.labName || client?.name || ""}`.slice(0, 250),
      // No query of our own: Wayl appends "/?referenceId=…&orderid=…" to this URL as is.
      redirectionUrl: `${origin}/api/payment/wayl/return`,
      webhookUrl: `${origin}/api/payment/wayl/webhook`,
    });
    await prisma.payment.update({ where: { id: payment.id }, data: { waylId: link.id, url: link.url } });
    logPayment("link_created", { clientId, reference, planId: plan.id, amount: plan.price, outcome: "created" });
    return { reference, url: link.url, amount: plan.price, reused: false };
  } catch (e) {
    logPayment("link_failed", { clientId, reference, planId: plan.id, amount: plan.price, outcome: "failed", errorType: e?.name, httpStatus: e?.status });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: "failed", note: String(e.message).slice(0, 300) },
    });
    throw e;
  }
}

/**
 * Brings a payment up to date with Wayl. Returns the row's status:
 * "paid" | "pending" | "cancelled" | "failed" | "error", or null if there is no such payment.
 * `clientId` (optional) limits it to that lab's payments.
 *
 * A "cancelled" attempt is still checked: if the card went through a moment before the payer cancelled,
 * Wayl reports it paid later (webhook) and it is recorded — money taken is never ignored.
 */
async function settlePayment(reference, clientId) {
  const p = await prisma.payment.findUnique({ where: { reference: String(reference || "") } });
  if (!p || (clientId && p.clientId !== clientId)) return null;
  if (p.status !== "pending" && p.status !== "cancelled") return p.status;

  const s = await linkStatus(p.reference);
  if (!s.paid && p.status === "cancelled") return "cancelled";
  if (s.closed) {
    await prisma.payment.updateMany({
      where: { id: p.id, status: "pending" },
      data: { status: "failed", note: `Wayl: ${s.status}` },
    });
    logPayment("link_closed", { clientId: p.clientId, reference: p.reference, planId: p.planId, amount: p.amount, waylStatus: s.status, outcome: "failed" });
    return "failed";
  }
  if (!s.paid) return "pending";

  // Claim it: only one caller moves pending → paid (webhook, return page and app poll can arrive together).
  const claimed = await prisma.payment.updateMany({
    where: { id: p.id, status: { in: ["pending", "cancelled"] } },
    data: { status: "paid", paidAt: s.completedAt ? new Date(s.completedAt) : new Date(), method: s.method },
  });
  if (!claimed.count) {
    return (await prisma.payment.findUnique({ where: { id: p.id }, select: { status: true } }))?.status;
  }

  let boughtFull = false;
  try {
    await prisma.$transaction(async (tx) => {
      // Lock the lab's row: two payments of the same lab settling at once go one after the other, so the
      // second sees the first one's plan and end date (no lost month, no downgrade after buying PAID).
      await tx.$queryRaw`SELECT id FROM "Client" WHERE id = ${p.clientId} FOR UPDATE`;
      const client = await tx.client.findUnique({
        where: { id: p.clientId },
        select: { planId: true, expiredAt: true, Plan: { select: { type: true } } },
      });
      const plan = await tx.plan.findUnique({ where: { id: p.planId }, select: { type: true } });

      // The lab already owns the full system (e.g. a cancelled subscription attempt that went through
      // late, after it bought PAID): never downgrade it. The payment stays on record.
      if (client.Plan?.type === "PAID") throw new AlreadyOwned();

      // PAID: the full system, owned — no expiry. SUBSCRIPTION: one more month (see nextExpiry).
      const expiredAt = plan.type === "PAID" ? null : nextExpiry(client).until;
      boughtFull = plan.type === "PAID";
      await tx.client.update({ where: { id: p.clientId }, data: { planId: p.planId, expiredAt } });
      const invoice = await tx.invoice.create({
        data: { clientId: p.clientId, planId: p.planId, type: "UPDATE", price: p.amount },
      });
      await tx.payment.update({
        where: { id: p.id },
        data: { invoiceId: invoice.id, note: `Wayl ${p.reference}${s.method ? ` · ${s.method}` : ""}` },
      });
    });
    // Owns the full system now: any other link of this lab that could still be paid is closed at once.
    if (boughtFull) {
      closeOpenAttempts(p.clientId).catch((e) => console.error("[payments] could not close open links", p.clientId, e));
    }
    logPayment("paid", { clientId: p.clientId, reference: p.reference, planId: p.planId, amount: p.amount, method: s.method || undefined, boughtFull, outcome: "plan_applied" });
    return "paid";
  } catch (e) {
    if (e instanceof AlreadyOwned) {
      logPayment("paid", { clientId: p.clientId, reference: p.reference, planId: p.planId, amount: p.amount, method: s.method || undefined, outcome: "already_owned" });
      // Final: nothing to apply. Left as "error" for the team to see.
      console.warn("[payments] paid after the lab already owned the full system", p.reference);
      await prisma.payment.update({
        where: { id: p.id },
        data: { status: "error", note: ALREADY_OWNED_NOTE },
      });
      return "error";
    }
    // Paid on Wayl but not applied (a database hiccup…). Usually temporary: hand the claim back so the next
    // webhook retry or app poll applies it, and throw so the webhook answers non-2xx (Wayl retries).
    // Retried by time, not by count: the app checks every few seconds, so a count would run out in a minute.
    const since = new Date(/^RETRY since (\S+):/.exec(p.note || "")?.[1] || Date.now());
    const failingFor = Date.now() - (isNaN(since) ? Date.now() : since.getTime());
    const message = String(e.message).slice(0, 250);
    if (failingFor < RETRY_FOR_MS) {
      logPayment("renewal_retry", { clientId: p.clientId, reference: p.reference, planId: p.planId, amount: p.amount, failingForSec: Math.round(failingFor / 1000), errorType: e?.name, outcome: "will_retry" });
      console.error(`[payments] paid but renewal failed (failing for ${Math.round(failingFor / 1000)}s), will retry`, p.reference, e);
      await prisma.payment.update({
        where: { id: p.id },
        data: { status: p.status, paidAt: null, method: null, note: `RETRY since ${since.toISOString()}: ${message}` },
      });
      throw new Error(`Renewal failed, will retry: ${message}`);
    }
    // Still failing an hour later: stop retrying and leave it for the team (GET /api/payment/all?attention=1).
    logPayment("renewal_failed", { clientId: p.clientId, reference: p.reference, planId: p.planId, amount: p.amount, errorType: e?.name, outcome: "needs_manual_fix" });
    console.error("[payments] ATTENTION: paid but renewal failed for good — apply it by hand", p.reference, e);
    await prisma.payment.update({
      where: { id: p.id },
      data: { status: "error", note: `FAILED since ${since.toISOString()}: ${message}` },
    });
    return "error";
  }
}

/**
 * Closes a pending attempt so nobody can pay it any more, then marks the row "cancelled". Returns the row's
 * status, or "open" when the link could still be paid: Wayl didn't answer or didn't close it (the payer may
 * be paying right now — "Processing"). A link paid a moment ago is recorded instead ("paid").
 */
async function closeAttempt(reference, note) {
  const p = await prisma.payment.findUnique({ where: { reference } });
  if (!p || p.status !== "pending") return p?.status ?? null;

  let link = null;
  try {
    // Closes it only if unpaid, and tells us its state either way.
    link = await invalidateIfPending(reference);
    // In case Wayl's "pending" doesn't cover a link nobody has opened yet: close that one outright.
    if (link.open && link.status !== "Processing") {
      await invalidateLink(reference);
      link = await linkStatus(reference);
    }
  } catch (e) {
    // Wayl has no such link: it was never made (the request stopped before Wayl answered) — nothing to pay.
    if (e.status === 404 && !p.url) link = { paid: false, open: false, closed: true, status: "NotFound" };
    else {
      console.error("[payments] could not close", reference, e.message);
      link = await linkStatus(reference).catch(() => null);
    }
  }

  if (link?.paid) {
    // Paid a moment ago: record it, never cancel it.
    const status = await settlePayment(reference).catch(() => null);
    return status === "paid" || status === "error" ? status : "open";
  }
  // Someone is paying on it right now: never dead, however old — wait for Wayl to finish it either way.
  if (link?.status === "Processing") return "open";
  // Dead when Wayl says it can't be paid any more, or — only when Wayl can't be asked — once it has
  // expired anyway (a few minutes' margin).
  const expired = Date.now() - new Date(p.createdAt).getTime() > LINK_TTL_MS + 5 * 60 * 1000;
  if (!expired && (!link || link.open)) return "open";

  const done = await prisma.payment.updateMany({
    where: { reference, status: "pending" },
    data: { status: "cancelled", note },
  });
  if (done.count) return "cancelled";
  return (await prisma.payment.findUnique({ where: { reference }, select: { status: true } }))?.status || null;
}

/**
 * Closes every link of this lab that could still be paid. Called once the lab owns the full system (bought
 * online, or set by an admin): from then on no payment of it must go through. A link that can't be closed
 * right now is tried again on the lab's next /plans or pay request.
 */
async function closeOpenAttempts(clientId, note = "Closed: the lab owns the full system") {
  const open = await prisma.payment.findMany({
    where: { clientId, status: "pending" },
    select: { reference: true },
  });
  return Promise.all(
    open.map((r) =>
      closeAttempt(r.reference, note).catch((e) => {
        console.error("[payments] could not close", r.reference, e.message);
        return "open";
      })
    )
  );
}

/**
 * The payer cancelled. Asks Wayl first: if it was paid after all it is recorded ("paid"); otherwise the
 * link is invalidated on Wayl and the attempt marked "cancelled" — it can't be paid or offered again.
 * "pending" means the link couldn't be closed (Wayl didn't answer): nothing changed.
 */
async function cancelPayment(reference, clientId) {
  reference = String(reference || "");
  let status = null;
  try {
    status = await settlePayment(reference, clientId);
  } catch (e) {
    // Wayl unreachable: cancel anyway (closeAttempt still tries to invalidate the link).
    console.error("[payments] cancel: could not check", reference, e.message);
    const p = await prisma.payment.findUnique({ where: { reference } });
    status = p && (!clientId || p.clientId === clientId) ? p.status : null;
  }
  if (status !== "pending") return status;
  const closed = await closeAttempt(reference, "Cancelled by the payer");
  // Couldn't close the link: it is still pending, and still watched (the app keeps polling).
  return closed === "open" ? "pending" : closed;
}

module.exports = {
  MIN_AMOUNT,
  payablePlans,
  startPayment,
  settlePayment,
  cancelPayment,
  closeOpenAttempts,
  isOwner,
  canRenew,
  isAlreadyOwned,
  logPayment,
};
