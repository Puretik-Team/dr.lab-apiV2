const prisma = require("../prisma/prismaClient");

const requirePaidPlan = async (req, res, next) => {
  try {
    const client = await prisma.client.findUnique({
      where: { id: parseInt(req.user.clientId) },
      select: { expiredAt: true, Plan: { select: { type: true } } },
    });
    if (!client) return res.status(404).json({ error: "Client not found" });
    if (client.Plan?.type === "FREE") {
      return res.status(402).json({ error: "This needs a subscription", code: "PLAN_REQUIRED" });
    }
    // if (client.Plan?.type === "SUBSCRIPTION" && !(client.expiredAt > new Date())) {
    //   return res.status(402).json({ error: "Your subscription has ended", code: "SUBSCRIPTION_EXPIRED" });
    // }
    next();
  } catch (error) {
    console.error("Error in requirePaidPlan:", error);
    res.status(500).json({ error: "Could not check the plan" });
  }
};

module.exports = requirePaidPlan;
