const rateLimit = require("express-rate-limit");

// Held in memory, by IP address. Kept here so an admin can clear it.
const otpStore = new rateLimit.MemoryStore();

// Limit: max 5 requests per 15 minutes
const otpLimiter = rateLimit({
  store: otpStore,
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // limit each IP to 5 requests per windowMs
  message: {
    error: "Too many requests, please try again after 15 minutes.",
  },
});

module.exports = { otpLimiter, resetOtpLimit: () => otpStore.resetAll() };
