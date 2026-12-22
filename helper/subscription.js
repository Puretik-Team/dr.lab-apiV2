// The one place that decides what a subscription allows. No database access.

/** "active" | "free" | "expired" for one lab (needs `expiredAt` and `Plan.type`). */
function subscriptionState(client, now = new Date()) {
  const type = client?.Plan?.type;
  if (type === "PAID") return "active";
  if (type === "FREE") return "free";
  if (type === "SUBSCRIPTION" && client.expiredAt && new Date(client.expiredAt) > now) return "active";
  return "expired";
}

/**
 * What one account may do: { access: "full" | "free" | "blocked", reason: "EXPIRED" | "NONE" | null }.
 * Each account needs its own subscription. `lab` is the lab it works in; `ownLab` is its own lab, only when
 * it works in another one. `shared`: the lab has more than one account, which only subscribed accounts may use.
 * NONE: it never subscribed, but works in a lab that is shared or not free.
 */
function accessFor({ lab, ownLab, shared = false }, now = new Date()) {
  const own = subscriptionState(ownLab || lab, now);
  if (own === "active") return { access: "full", reason: null };
  if (own === "expired") return { access: "blocked", reason: "EXPIRED" };
  if (subscriptionState(lab, now) === "free" && !shared) return { access: "free", reason: null };
  return { access: "blocked", reason: "NONE" };
}

/** Sync needs both sides: the account's own subscription and the one of the lab it works in. */
function canSync({ lab, ownLab }, now = new Date()) {
  return [lab, ownLab || lab].every((client) => subscriptionState(client, now) === "active");
}

/**
 * `expiredAt`: when the account's own subscription ended, if that is what blocks it.
 * `endsAt`: when it will end, so the app knows when to ask again.
 */
function accessDates({ lab, ownLab, shared }, now = new Date()) {
  const own = ownLab || lab;
  const { access, reason } = accessFor({ lab, ownLab, shared }, now);
  return {
    expiredAt: reason === "EXPIRED" ? own?.expiredAt || null : null,
    endsAt: access === "full" && own.Plan.type === "SUBSCRIPTION" ? new Date(own.expiredAt) : null,
  };
}

module.exports = { subscriptionState, accessFor, canSync, accessDates };
