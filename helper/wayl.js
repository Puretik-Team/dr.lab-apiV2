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
 *       POST /api/v1/links/{referenceId}/invalidate.
 */

const BASE = "https://api.thewayl.com";
const env = () => (String(process.env.WAYL_ENV || "").trim() === "live" ? "live" : "test");

/** Statuses that mean the money was taken. */
const PAID = ["Complete", "Delivered"];
/** Statuses that mean it will never be paid. */
const CLOSED = ["Cancelled", "Rejected", "Returned"];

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

async function call(path, { method = "GET", body } = {}) {
  const token = String(process.env.WAYL_TOKEN || "").trim();
  if (!token) throw new Error("WAYL_TOKEN is not set");
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "X-WAYL-AUTHENTICATION": token,
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("[wayl]", method, path, res.status, JSON.stringify(data).slice(0, 400));
    throw new Error(data?.message || `Wayl ${res.status}`);
  }
  return data?.data;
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
      linkExpiresIn: "1h",
    },
  });
  return { id: d?.id || null, url: d?.url };
}

/** The link's state: { paid, closed, status, method, completedAt }. */
async function linkStatus(referenceId) {
  const d = await call(`/api/v1/links/${encodeURIComponent(referenceId)}`);
  const status = d?.status || "";
  return {
    paid: PAID.includes(status),
    closed: CLOSED.includes(status),
    status,
    method: d?.paymentMethod || null,
    completedAt: d?.completedAt || null,
  };
}

/** Closes an unpaid link on Wayl: nobody can pay it after this. Throws if Wayl refuses (e.g. it was just paid). */
async function invalidateLink(referenceId) {
  await call(`/api/v1/links/${encodeURIComponent(referenceId)}/invalidate`, { method: "POST" });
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

module.exports = { waylLive, waylReady, createLink, linkStatus, invalidateLink, validSignature };
