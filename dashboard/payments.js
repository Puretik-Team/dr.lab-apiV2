const express = require("express");
const adminAuth = require("../middleware/adminAuth");
const prisma = require("../prisma/prismaClient");
const { parsePaging } = require("./paging");

const router = express.Router();

const STATUSES = ["pending", "paid", "cancelled", "failed", "error"];

// GET /api/dashboard/payments?take&skip&q&status — online (Wayl) payments, newest first, with totals.
// q matches the lab's name, owner, phone or the payment reference.
router.get("/", adminAuth, async (req, res) => {
  try {
    const { take, skip, q } = parsePaging(req.query);
    const status = STATUSES.includes(req.query.status) ? req.query.status : undefined;
    const where = {
      ...(status && { status }),
      ...(q && {
        OR: [
          { reference: { contains: q, mode: "insensitive" } },
          { Client: { labName: { contains: q, mode: "insensitive" } } },
          { Client: { name: { contains: q, mode: "insensitive" } } },
          { Client: { phone: { contains: q } } },
        ],
      }),
    };

    const [data, total, byStatus, paid] = await Promise.all([
      prisma.payment.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take,
        skip,
        include: {
          Client: { select: { id: true, name: true, labName: true, phone: true } },
          Plan: { select: { id: true, name: true, type: true } },
        },
      }),
      prisma.payment.count({ where }),
      prisma.payment.groupBy({ by: ["status"], _count: { _all: true } }),
      prisma.payment.aggregate({ where: { status: "paid" }, _sum: { amount: true } }),
    ]);

    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const row of byStatus) counts[row.status] = row._count._all;

    res.json({ data, total, take, skip, stats: { counts, paidAmount: paid._sum.amount || 0 } });
  } catch (error) {
    console.error("Error listing payments:", error);
    res.status(500).json({ error: "Could not list payments" });
  }
});

module.exports = router;
