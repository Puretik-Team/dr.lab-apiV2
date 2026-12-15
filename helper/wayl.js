const crypto = require("crypto");

/* Wayl (wayl.io) — the only file that talks to the payment gateway.
 *
 * Env (server only, never in git):
 *   WAYL_ENABLED         "false" turns online payment off for every lab (new payments only: payments already
 *                        started still finish and are recorded). Unset or anything else = on.
 *   WAYL_TOKEN           merchant API token (X-WAYL-AUTHENTICATION)
 *   WAYL_WEBHOOK_SECRET  our own random secret (10+ chars); Wayl signs webhooks with it (HMAC-SHA256 of the raw body)
 *   WAYL_ENV             "live" to take real money. Anything else (or unset) = "test".
 *   WAYL_TEST_CLIENTS    in test mode, the Client ids allowed to pay (a test card renews a plan for real,
 *                        so test mode is never open to every lab). ISDEV=true allows any lab.
 *
 * Docs: https://wayl.io/docs — POST /api/v1/links, GET /api/v1/links/{referenceId},
 *       POST /api/v1/links/{referenceId}/invalidate, POST /api/v1/links/{referenceId}/invalidate-if-pending.
 */

const BASE = "https://api.thewayl.com";
const env = () => (String(process.env.WAYL_ENV || "").trim() === "live" ? "live" : "test");

/** Statuses that mean the money was taken. */
const PAID = ["Complete", "Delivered"];
/** Statuses that mean it will never be paid. */
const CLOSED = ["Cancelled", "Rejected", "Returned"];
/** Statuses that mean it can still be paid ("Processing" = the payer is paying right now). */
const OPEN = ["Created", "Pending", "Processing"];

/** How long a link stays payable — sent to Wayl as linkExpiresIn. */
const LINK_EXPIRES_IN = "1h";
const LINK_TTL_MS = 60 * 60 * 1000;

const waylLive = () => env() === "live";

/** Can this lab pay online? Off when WAYL_ENABLED=false. Live: yes. Test mode: only listed test clients (or local work, ISDEV=true). */
function waylReady(clientId) {
  if (String(process.env.WAYL_ENABLED || "").trim().toLowerCase() === "false") return false;
  if (
    !String(process.env.WAYL_TOKEN || "").trim() ||
    String(process.env.WAYL_WEBHOOK_SECRET || "").trim().length < 10
  )
    return false;
  if (env() === "live" || String(process.env.ISDEV || "").trim() === "true") return true;
  const ids = String(process.env.WAYL_TEST_CLIENTS || "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter(Boolean);
  return ids.includes(Number(clientId));
}

async function call(path, { method = "GET", body, timeout = 20_000 } = {}) {
  const token = String(process.env.WAYL_TOKEN || "").trim();
  if (!token) throw new Error("WAYL_TOKEN is not set");
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "X-WAYL-AUTHENTICATION": token,
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("[wayl]", method, path, res.status, JSON.stringify(data).slice(0, 400));
    throw Object.assign(new Error(data?.message || `Wayl ${res.status}`), { status: res.status });
  }
  return data?.data;
}

/**
 * The checkout URL, opening in Arabic. Without ?lang= Wayl follows the payer's browser language (English on
 * most PCs). Not in Wayl's docs, and the payer can still switch language on the page.
 */
function inArabic(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("lang", "ar");
    return u.toString();
  } catch {
    return url; // never lose a payable link over its language
  }
}

/**
 * A checkout link for `total` IQD. Returns { id, url }.
 * `label` is what the payer sees; the link expires after an hour.
 */
async function createLink({ referenceId, total, label, redirectionUrl, webhookUrl }) {
  const secret = String(process.env.WAYL_WEBHOOK_SECRET || "").trim();
  const d = await call("/api/v1/links", {
    method: "POST",
    body: {
      env: env(),
      referenceId,
      total,
      currency: "IQD",
      lineItem: [{ label, amount: total, type: "increase" }],
      redirectionUrl,
      // Both required by Wayl (despite the docs) — waylReady() checks the secret is set.
      webhookUrl,
      webhookSecret: secret,
      linkExpiresIn: LINK_EXPIRES_IN,
    },
  });
  return { id: d?.id || null, url: inArabic(d?.url) };
}

/** { paid, closed, open, status, method, completedAt } from a link as Wayl returns it. */
function readLink(d) {
  const status = d?.status || "";
  return {
    paid: PAID.includes(status),
    closed: CLOSED.includes(status),
    open: OPEN.includes(status),
    status,
    method: d?.paymentMethod || null,
    completedAt: d?.completedAt || null,
  };
}

/** The link's state (see readLink). Short timeout: callers treat "no answer" as "still pending". */
async function linkStatus(referenceId) {
  return readLink(await call(`/api/v1/links/${encodeURIComponent(referenceId)}`, { timeout: 10_000 }));
}

/** Closes an unpaid link on Wayl: nobody can pay it after this. Throws if Wayl refuses (e.g. it was just paid). */
async function invalidateLink(referenceId) {
  await call(`/api/v1/links/${encodeURIComponent(referenceId)}/invalidate`, { method: "POST", timeout: 10_000 });
}

/**
 * Closes the link only if it is still unpaid; otherwise leaves it as it is and still succeeds.
 * Either way returns the link's state after the call (see readLink), so a paid link is never mistaken
 * for a closed one.
 */
async function invalidateIfPending(referenceId) {
  return readLink(
    await call(`/api/v1/links/${encodeURIComponent(referenceId)}/invalidate-if-pending`, {
      method: "POST",
      timeout: 10_000,
    })
  );
}

/** Is this webhook really from Wayl? HMAC-SHA256 of the raw body with our secret, hex, constant-time. */
function validSignature(rawBody, signature) {
  const secret = String(process.env.WAYL_WEBHOOK_SECRET || "").trim();
  if (!secret || !signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature).trim().replace(/^sha256=/i, ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  LINK_TTL_MS,
  waylLive,
  waylReady,
  createLink,
  linkStatus,
  invalidateLink,
  invalidateIfPending,
  validSignature,
};
