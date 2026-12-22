const express = require("express");
const clientAuth = require("../middleware/clientAuth");
const adminAuth = require("../middleware/adminAuth");
const prisma = require("../prisma/prismaClient");
const { waylReady, validSignature } = require("../helper/wayl");
const { payablePlans, startPayment, settlePayment, cancelPayment, isAlreadyOwned, logPayment } = require("../helper/payments");
const { loadAccess } = require("../helper/accountAccess");

/* Online plan renewal through Wayl. Mounted at /api/payment.
 *
 *   GET  /plans               (app)   { screen, plans, selectedPlanId, client } — screen is what the app shows:
 *                                     choose | owned | ownerOnly | unavailable (start and cancel are owner-only)
 *   POST /wayl/start          (app)   { planId } → { reference, url } — the app opens url in the browser
 *   GET  /wayl/status/:ref    (app)   settles with Wayl → { status, screen, final, client }
 *   POST /wayl/cancel/:ref    (app)   the payer cancelled → { status, screen, final, client }
 *
 * Every decision is made here; the app only shows the screen it is given. Payment screens:
 *   waiting | cancelled | failed | error | ownedAlready | paidMonthly | paidFull — final = the app stops waiting.
 *   ownedAlready: paid after the lab already owned the full version (nothing applied, the team follows up).
 *   GET  /wayl/return                 where Wayl sends the browser after paying (a plain page)
 *   POST /wayl/webhook                Wayl's callback — see waylWebhook, mounted in index.js before express.json
 *   GET  /all                 (admin) payment attempts, newest first; ?attention=1 → only the ones the team
 *                                     must handle (paid on Wayl but not applied)
 */

const router = express.Router();

/**
 * This API's public address (Wayl sends the payer back here and calls our webhook on it).
 * API_PUBLIC_URL on the server (e.g. https://app.drlab.app, without /api); otherwise the request's own host.
 */
function origin(req) {
  const fixed = String(process.env.API_PUBLIC_URL || "").trim().replace(/\/+$/, "").replace(/\/api$/, "");
  if (fixed) return fixed;
  const host = req.get("host") || "";
  if (/^(localhost|127\.)/.test(host) && process.env.NODE_ENV === "production" && process.env.ISDEV !== "true") {
    // Behind a proxy that hides the domain: a localhost URL would send the payer nowhere.
    console.error("[payment] set API_PUBLIC_URL — the request host is", host);
    return null;
  }
  return `${req.protocol}://${host}`;
}

const OWNER_ONLY = { error: "Only the lab owner can pay", code: "OWNER_ONLY", screen: "ownerOnly" };

const FINAL = ["paidMonthly", "paidFull", "failed", "error", "ownedAlready"];

/** The screen for a payment in this status. On a cancel, a link Wayl had already closed reads as cancelled. */
async function paymentScreen(reference, status, { cancelling = false } = {}) {
  if (status === "paid") {
    const p = await prisma.payment.findUnique({
      where: { reference: String(reference) },
      select: { Plan: { select: { type: true } } },
    });
    return p?.Plan?.type === "PAID" ? "paidFull" : "paidMonthly";
  }
  if (status === "error") {
    const p = await prisma.payment.findUnique({ where: { reference: String(reference) }, select: { note: true } });
    return isAlreadyOwned(p) ? "ownedAlready" : "error";
  }
  if (status === "failed" && cancelling) return "cancelled";
  return { pending: "waiting", cancelled: "cancelled", failed: "failed", error: "error" }[status] || "waiting";
}

const paymentView = async (reference, status, clientId, opts) => {
  const screen = await paymentScreen(reference, status, opts);
  return { status, screen, final: FINAL.includes(screen), client: await clientView(clientId) };
};

const clientView = (clientId) =>
  prisma.client.findUnique({
    where: { id: clientId },
    select: { id: true, expiredAt: true, planId: true, Plan: true },
  });

router.get("/plans", clientAuth, async (req, res) => {
  try {
    // An account moved into another lab pays for its own lab, not the one it works in.
    const { billingClientId: clientId, canPay } = await loadAccess(req.user);
    const [plans, client] = await Promise.all([payablePlans(clientId), clientView(clientId)]);
    const screen =
      client?.Plan?.type === "PAID"
        ? "owned"
        : !canPay
          ? "ownerOnly"
          : waylReady(clientId) && plans.length
            ? "choose"
            : "unavailable";
    // Preselected: the lab's current plan if it can be bought, otherwise the first one.
    const selectedPlanId = (plans.find((p) => p.id === client?.planId) || plans[0])?.id ?? null;
    res.json({ screen, plans: screen === "choose" ? plans : [], selectedPlanId, client });
  } catch (error) {
    console.error("Error fetching payment plans:", error);
    res.status(500).json({ error: "Could not fetch plans" });
  }
});

router.post("/wayl/start", clientAuth, async (req, res) => {
  let clientId = parseInt(req.user.clientId);
  try {
    const account = await loadAccess(req.user);
    clientId = account.billingClientId;
    if (!account.canPay) {
      logPayment("start", { clientId, outcome: "owner_only" });
      return res.status(403).json(OWNER_ONLY);
    }
  } catch (error) {
    logPayment("start", { clientId, outcome: "failed", errorType: error?.name });
    console.error("[payment start] owner check", error);
    return res.status(500).json({ error: "Could not open the payment page, try again shortly" });
  }
  if (!waylReady(clientId)) {
    logPayment("start", { clientId, outcome: "unavailable" });
    return res.status(400).json({ error: "Online payment is not available yet, please contact us", screen: "unavailable" });
  }
  const planId = parseInt(req.body?.planId);
  if (!planId) {
    logPayment("start", { clientId, outcome: "missing_plan" });
    return res.status(400).json({ error: "Missing plan" });
  }
  const base = origin(req);
  if (!base) {
    logPayment("start", { clientId, planId, outcome: "no_public_url" });
    return res.status(500).json({ error: "Online payment is not available yet, please contact us" });
  }

  try {
    const started = await startPayment(clientId, planId, base);
    if (started.alreadyPaid) logPayment("start", { clientId, planId, reference: started.reference, outcome: "already_paid" });
    res.json(started);
  } catch (error) {
    const refused = error.message === "bad plan" ? "bad_plan" : ["OWNS_FULL", "STILL_OPEN"].includes(error.code) ? error.code.toLowerCase() : null;
    if (refused) logPayment("start", { clientId, planId, outcome: refused });
    if (error.message === "bad plan") {
      return res.status(400).json({ error: "This plan can't be paid online" });
    }
    if (error.code === "OWNS_FULL") {
      return res.status(400).json({ error: "You already own the full version", code: "OWNS_FULL", screen: "owned" });
    }
    if (error.code === "STILL_OPEN") {
      return res.status(409).json({ error: "An earlier payment is still open, try again in a minute", code: "STILL_OPEN" });
    }
    logPayment("start", { clientId, planId, outcome: "failed", errorType: error?.name });
    console.error("[payment start]", error);
    res.status(502).json({ error: "Could not open the payment page, try again shortly" });
  }
});

router.get("/wayl/status/:reference", clientAuth, async (req, res) => {
  let clientId;
  let status;
  try {
    clientId = (await loadAccess(req.user)).billingClientId;
  } catch (error) {
    console.error("[payment status]", error);
    return res.status(500).json({ error: "Could not check the payment" });
  }
  try {
    status = await settlePayment(req.params.reference, clientId);
  } catch (error) {
    console.error("[payment status]", error);
    status = "pending"; // Wayl unreachable: the app asks again shortly
  }
  if (!status) {
    logPayment("status", { clientId, reference: req.params.reference, outcome: "not_found" });
    return res.status(404).json({ error: "Payment not found" });
  }
  try {
    const view = await paymentView(req.params.reference, status, clientId);
    if (view.final) logPayment("status", { clientId, reference: req.params.reference, status, screen: view.screen, outcome: "final" });
    res.json(view);
  } catch (error) {
    console.error("[payment status]", error);
    res.json({ status, screen: "waiting", final: false }); // ask again shortly
  }
});

router.post("/wayl/cancel/:reference", clientAuth, async (req, res) => {
  try {
    const { billingClientId: clientId, canPay } = await loadAccess(req.user);
    if (!canPay) return res.status(403).json(OWNER_ONLY);
    const status = await cancelPayment(req.params.reference, clientId);
    if (!status) return res.status(404).json({ error: "Payment not found" });
    const view = await paymentView(req.params.reference, status, clientId, { cancelling: true });
    logPayment("cancel", { clientId, reference: req.params.reference, status, screen: view.screen, outcome: view.screen });
    res.json(view);
  } catch (error) {
    console.error("[payment cancel]", error);
    res.status(500).json({ error: "Could not cancel the payment" });
  }
});

const RETURN_TEXT = {
  paid: ["تم الدفع ✓", "تجدّد اشتراكك لشهر. ارجع إلى تطبيق Dr.Lab — سيتحدّث تلقائياً."],
  paidFull: ["تم الدفع ✓", "أصبحت تملك النسخة الكاملة من Dr.Lab. ارجع إلى التطبيق — سيتحدّث تلقائياً."],
  cancelled: ["أُلغيت الدفعة", "لم يُسحب أي مبلغ. يمكنك إغلاق هذه الصفحة والعودة إلى تطبيق Dr.Lab."],
  failed: ["لم تكتمل الدفعة", "لم يُسحب أي مبلغ. يمكنك المحاولة مرة أخرى من تطبيق Dr.Lab."],
  error: ["استلمنا دفعتك", "حصل تأخير في تفعيل باقتك وسيكمله فريقنا. ارجع إلى تطبيق Dr.Lab."],
  ownedAlready: ["لديك النسخة الكاملة مسبقاً", "لم تُضف هذه الدفعة إلى حسابك لأنك تملك النسخة الكاملة. سيتواصل معك فريقنا."],
  pending: ["دفعتك قيد المعالجة", "ارجع إلى تطبيق Dr.Lab — سيتحدّث حسابك تلقائياً خلال دقائق."],
};

// The browser lands here after Wayl (?referenceId=…). It settles the payment (by reference only — the state
// itself is always read from Wayl) and tells the payer to go back to the desktop app.
router.get("/wayl/return", async (req, res) => {
  // Anything after a "/" is Wayl's own suffix glued onto the URL.
  const reference = String(req.query.referenceId || "").split("/")[0].trim();
  let status = "pending";
  if (reference) {
    try {
      status = (await settlePayment(reference)) || "failed";
    } catch (error) {
      console.error("[payment return]", reference, error);
    }
  } else {
    status = "failed";
  }
  if (status === "paid" || status === "error") {
    // Say what was bought (one month of subscription, or the full system), or that it wasn't applied
    // because the lab already owned the full system.
    const p = await prisma.payment
      .findUnique({ where: { reference }, select: { note: true, Plan: { select: { type: true } } } })
      .catch(() => null);
    if (status === "paid" && p?.Plan?.type === "PAID") status = "paidFull";
    if (status === "error" && isAlreadyOwned(p)) status = "ownedAlready";
  }
  logPayment("return", { reference: reference || undefined, status, outcome: status });
  const [title, text] = RETURN_TEXT[status] || RETURN_TEXT.pending;
  res
    .status(200)
    .type("html")
    .send(`<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Dr.Lab</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:#f5f7fb;margin:0;display:grid;place-items:center;min-height:100vh}
.c{background:#fff;border-radius:16px;padding:40px 32px;max-width:420px;text-align:center;box-shadow:0 4px 24px rgba(0,0,0,.06)}
h1{font-size:22px;margin:0 0 12px}p{color:#555;line-height:1.7;margin:0}</style></head>
<body><div class="c"><h1>${title}</h1><p>${text}</p></div></body></html>`);
});

/* Wayl calls this when a payment link changes state. Needs the raw body for the signature, so index.js
   mounts it with express.raw before express.json. The body is only trusted for its referenceId (after
   the signature check): the payment state itself is read back from Wayl by settlePayment. Answers 200
   once handled, so Wayl stops retrying. */
async function waylWebhook(req, res) {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  if (!validSignature(raw, req.get("x-wayl-signature-256"))) {
    logPayment("webhook", { outcome: "bad_signature" });
    return res.status(401).json({ ok: false });
  }
  let reference = "";
  try {
    reference = String(JSON.parse(raw.toString("utf8"))?.referenceId || "");
  } catch {
    // unreadable body: nothing to do
  }
  if (reference) {
    try {
      const status = await settlePayment(reference);
      logPayment("webhook", { reference, status, outcome: "handled" });
    } catch (error) {
      logPayment("webhook", { reference, outcome: "retry", errorType: error?.name });
      // Temporary error (Wayl unreachable…): not 2xx, so Wayl retries; the app's poll can settle it too.
      console.error("[wayl webhook]", reference, error);
      return res.status(503).json({ ok: false });
    }
  }
  res.json({ ok: true });
}

router.get("/all", adminAuth, async (req, res) => {
  try {
    const take = Math.min(parseInt(req.query.take) || 50, 200);
    const skip = parseInt(req.query.skip) || 0;
    // attention=1: paid on Wayl but not applied (the team looks at it by hand).
    const where = req.query.attention ? { status: "error" } : {};
    const [payments, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        take,
        skip,
        orderBy: { createdAt: "desc" },
        include: {
          Client: { select: { id: true, name: true, labName: true, phone: true } },
          Plan: { select: { id: true, name: true, type: true } },
        },
      }),
      prisma.payment.count({ where }),
    ]);
    res.json({ payments, total });
  } catch (error) {
    console.error("Error fetching payments:", error);
    res.status(500).json({ error: "Could not fetch payments" });
  }
});

module.exports = router;
module.exports.waylWebhook = waylWebhook;
