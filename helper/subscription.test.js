const test = require("node:test");
const assert = require("node:assert");
const { subscriptionState, accessFor, canSync, accessDates } = require("./subscription");

const NOW = new Date("2026-12-16T12:00:00Z");
const at = (ms) => new Date(NOW.getTime() + ms);
const DAY = 24 * 60 * 60 * 1000;
const lab = (type, expiredAt = null) => ({ Plan: { type }, expiredAt });

test("subscription state of one lab", () => {
  const cases = [
    [lab("PAID"), "active"],
    [lab("PAID", at(-DAY)), "active"],
    [lab("FREE"), "free"],
    [lab("FREE", at(-DAY)), "free"],
    [lab("SUBSCRIPTION", at(1000)), "active"],
    [lab("SUBSCRIPTION", at(0)), "expired"],
    [lab("SUBSCRIPTION", at(-DAY)), "expired"],
    [lab("SUBSCRIPTION"), "expired"],
    [{ expiredAt: at(DAY) }, "expired"],
    [null, "expired"],
  ];
  for (const [client, expected] of cases) {
    assert.strictEqual(subscriptionState(client, NOW), expected, JSON.stringify(client));
  }
});

const active = lab("SUBSCRIPTION", at(DAY));
const expired = lab("SUBSCRIPTION", at(-DAY));
const free = lab("FREE");

test("access of one account follows its own subscription; sync needs both", () => {
  const cases = [
    // lab, own lab, access, reason, sync
    [expired, null, "blocked", "EXPIRED", false],
    [free, null, "free", null, false],
    [active, null, "full", null, true],
    [active, active, "full", null, true],
    [expired, active, "full", null, false],
    [free, active, "full", null, false],
    [active, expired, "blocked", "EXPIRED", false],
    [free, expired, "blocked", "EXPIRED", false],
    [active, free, "blocked", "NONE", false],
    [expired, free, "blocked", "NONE", false],
    [free, free, "free", null, false],
  ];
  for (const [l, ownLab, access, reason, sync] of cases) {
    assert.deepStrictEqual(accessFor({ lab: l, ownLab }, NOW), { access, reason });
    assert.strictEqual(canSync({ lab: l, ownLab }, NOW), sync);
  }
});

test("dates the app is told are the account's own", () => {
  const none = { expiredAt: null, endsAt: null };
  const later = lab("SUBSCRIPTION", at(5 * DAY));
  assert.deepStrictEqual(accessDates({ lab: expired, ownLab: null }, NOW), { expiredAt: at(-DAY), endsAt: null });
  assert.deepStrictEqual(accessDates({ lab: active, ownLab: expired }, NOW), { expiredAt: at(-DAY), endsAt: null });
  assert.deepStrictEqual(accessDates({ lab: active, ownLab: null }, NOW), { expiredAt: null, endsAt: at(DAY) });
  assert.deepStrictEqual(accessDates({ lab: active, ownLab: later }, NOW), { expiredAt: null, endsAt: at(5 * DAY) });
  assert.deepStrictEqual(accessDates({ lab: active, ownLab: free }, NOW), none);
  assert.deepStrictEqual(accessDates({ lab: lab("PAID", at(-DAY)), ownLab: null }, NOW), none);
  assert.deepStrictEqual(accessDates({ lab: free, ownLab: null }, NOW), none);
  assert.deepStrictEqual(accessDates({ lab: null, ownLab: null }, NOW), none);
});
