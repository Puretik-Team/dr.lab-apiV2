const crypto = require("crypto");
const dayjs = require("dayjs");
const prisma = require("../prisma/prismaClient");
const { createLink, linkStatus, invalidateLink } = require("./wayl");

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
 * Plans this lab can buy online: active, not FREE, priced at or above the gateway minimum.
 * A lab that already owns the full system (PAID) has nothing left to buy. A lab that has ever been
 * invoiced for a monthly subscription is not offered the one-time full system: it renews monthly.
 */
async function payablePlans(clientId) {
  const client = await prisma.client.findUnique({
    where: { id: clientId },
    select: { Plan: { select: { type: true } } },
  });
  if (!client || client.Plan?.type === "PAID") return [];
  const subscribedBefore = await prisma.invoice.findFirst({
    where: { clientId, Plan: { type: "SUBSCRIPTION" } },
    select: { id: true },
  });
  const types = subscribedBefore ? ["SUBSCRIPTION"] : ["SUBSCRIPTION", "PAID"];
  return prisma.plan.findMany({
    where: { Active: true, type: { in: types }, price: { gte: MIN_AMOUNT } },
    select: { id: true, name: true, type: true, price: true, printLimit: true },
    orderBy: { price: "asc" },
  });
}

/** Thrown inside the renewal when the lab already owns the full system. */
class AlreadyOwned extends Error {}

/** Wayl links live an hour; one is reused only while it has a good while left. */
const REUSE_FOR_MS = 50 * 60 * 1000;
/** Attempts younger than this are checked with Wayl before a new one is made. */
const RECENT_MS = 2 * 60 * 60 * 1000;

/**
 * Returns { reference, url, amount, reused } — or { alreadyPaid: true, reference } when a recent attempt
 * turns out to be paid already. Guards against paying twice: an earlier attempt (even one the payer
 * cancelled a second too late) that went through is reported instead of charging again, and pressing pay
 * twice gets the same open link back, not a second one. Cancelled attempts are never reused.
 */
async function startPayment(clientId, planId, origin) {
  const recent = await prisma.payment.findMany({
    where: {
      clientId,
      status: { in: ["pending", "cancelled"] },
      createdAt: { gte: new Date(Date.now() - RECENT_MS) },
    },
    orderBy: { createdAt: "desc" },
  });
  for (const r of recent) {
    let status = r.status;
    try {
      status = await settlePayment(r.reference, clientId);
    } catch (e) {
      console.error("[payments] could not check", r.reference, e.message); // Wayl unreachable: treat as pending
    }
    if (status === "paid" || status === "error") return { alreadyPaid: true, reference: r.reference };
    r.status = status;
  }

  const plan = (await payablePlans(clientId)).find((p) => p.id === Number(planId));
  if (!plan) throw new Error("bad plan");

  // Same plan, still open on Wayl, fresh enough: hand back that link instead of making another.
  const open = recent.find(
    (r) =>
      r.status === "pending" &&
      r.planId === plan.id &&
      r.amount === plan.price &&
      r.url &&
      Date.now() - new Date(r.createdAt).getTime() < REUSE_FOR_MS
  );
  if (open) return { reference: open.reference, url: open.url, amount: open.amount, reused: true };

  // Any other link still open (another plan, or too old to reuse) is closed on Wayl first, so only one
  // attempt can ever be paid.
  for (const r of recent) {
    if (r.status !== "pending") continue;
    const status = await closeAttempt(r.reference, "Replaced by a new attempt");
    if (status === "paid" || status === "error") return { alreadyPaid: true, reference: r.reference };
  }

  const client = await prisma.client.findUnique({
    where: { id: clientId },
    select: { labName: true, name: true },
  });
  const reference = `dl-${clientId}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const payment = await prisma.payment.create({
    data: { clientId, planId: plan.id, reference, amount: plan.price },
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
    return { reference, url: link.url, amount: plan.price, reused: false };
  } catch (e) {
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

  try {
    await prisma.$transaction(async (tx) => {
      const client = await tx.client.findUnique({
        where: { id: p.clientId },
        select: { planId: true, expiredAt: true, Plan: { select: { type: true } } },
      });
      const plan = await tx.plan.findUnique({ where: { id: p.planId }, select: { type: true } });

      // The lab already owns the full system (e.g. a cancelled subscription attempt that went through
      // late, after it bought PAID): never downgrade it. The money is kept on record for a refund.
      if (client.Plan?.type === "PAID") throw new AlreadyOwned();

      let expiredAt = null; // PAID: the full system, owned — no expiry
      if (plan.type !== "PAID") {
        // A subscription still running (any subscription plan) gets the month added on top of the days
        // left; nothing running (FREE, expired, no date) starts today.
        const now = dayjs();
        const running =
          client.Plan?.type === "SUBSCRIPTION" && client.expiredAt && dayjs(client.expiredAt).isAfter(now);
        expiredAt = (running ? dayjs(client.expiredAt) : now).add(MONTHS, "month").toDate();
      }
      await tx.client.update({ where: { id: p.clientId }, data: { planId: p.planId, expiredAt } });
      const invoice = await tx.invoice.create({
        data: { clientId: p.clientId, planId: p.planId, type: "UPDATE", price: p.amount },
      });
      await tx.payment.update({
        where: { id: p.id },
        data: { invoiceId: invoice.id, note: `Wayl ${p.reference}${s.method ? ` · ${s.method}` : ""}` },
      });
    });
    return "paid";
  } catch (e) {
    // Paid on Wayl but not applied: flag it for the admin rather than lose it.
    const owned = e instanceof AlreadyOwned;
    if (owned) console.warn("[payments] paid after the lab already owned the full system — refund", p.reference);
    else console.error("[payments] paid but renewal failed", p.reference, e);
    await prisma.payment.update({
      where: { id: p.id },
      data: {
        status: "error",
        note: owned
          ? "REFUND: paid after the lab already owned the full system — plan left unchanged"
          : String(e.message).slice(0, 300),
      },
    });
    return "error";
  }
}

/**
 * Closes a pending attempt: invalidates its link on Wayl (nobody can pay it after that), then marks the
 * row "cancelled". If Wayl refuses because the link was paid a moment ago, that payment is recorded
 * instead. Returns the row's status.
 */
async function closeAttempt(reference, note) {
  try {
    await invalidateLink(reference);
  } catch (e) {
    let status = null;
    try {
      status = await settlePayment(reference);
    } catch (err) {
      // Wayl unreachable: fall through and cancel on our side.
    }
    if (status && status !== "pending") return status;
    // The link stays open until it expires (an hour); a payment made on it is still recorded by the webhook.
    console.error("[payments] could not invalidate", reference, e.message);
  }
  const done = await prisma.payment.updateMany({
    where: { reference, status: "pending" },
    data: { status: "cancelled", note },
  });
  if (done.count) return "cancelled";
  return (await prisma.payment.findUnique({ where: { reference }, select: { status: true } }))?.status || null;
}

/**
 * The payer cancelled. Asks Wayl first: if it was paid after all it is recorded ("paid"); otherwise the
 * link is invalidated on Wayl and the attempt marked "cancelled" — it can't be paid or offered again.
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
  return closeAttempt(reference, "Cancelled by the payer");
}

module.exports = { MIN_AMOUNT, payablePlans, startPayment, settlePayment, cancelPayment };
