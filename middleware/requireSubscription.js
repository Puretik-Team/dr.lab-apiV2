const { loadAccess } = require("../helper/accountAccess");

// Runs AFTER clientAuth, on work routes only.
const guard = ({ allowFree }) => async (req, res, next) => {
  try {
    const { lab, access, reason } = await loadAccess(req.user);
    if (!lab) return res.status(404).json({ error: "Client not found" });
    if (!lab.active) {
      return res.status(403).json({ error: "This lab is not active", code: "LAB_INACTIVE" });
    }
    if (access === "blocked") {
      return res
        .status(402)
        .json({ error: "Your subscription has ended", code: "SUBSCRIPTION_EXPIRED", reason });
    }
    // PLAN_REQUIRED does not lock the app: a free account keeps its other work.
    if (access === "free" && !allowFree) {
      return res.status(402).json({ error: "This needs a subscription", code: "PLAN_REQUIRED" });
    }
    next();
  } catch (error) {
    console.error("Error in requireSubscription:", error);
    res.status(500).json({ error: "Could not check the subscription" });
  }
};

module.exports = {
  /** Free accounts may use it; ended ones may not. */
  requireSubscription: guard({ allowFree: true }),
  /** Neither free nor ended accounts may use it. */
  requirePaidPlan: guard({ allowFree: false }),
};
