const express = require("express");
const adminAuth = require("../middleware/adminAuth");
const prisma = require("../prisma/prismaClient");
const dayjs = require("dayjs");

const router = express.Router();

router.get("/all", adminAuth, async (req, res) => {
  try {
    const invoices = await prisma.invoice.findMany({
      select: {
        id: true,
        type: true,
        price: true,
        note: true,
        createdAt: true,
        client: {
          select: {
            name: true,
            labName: true
          }
        },
        Plan: {
          select: {
            name: true
          }
        }
        
      },
      orderBy: {
        createdAt: 'desc', 
      }
    });
    res.json(invoices);
  } catch (error) {
    console.error("Error fetching invoices:", error);
    res.status(500).json({ error: "Could not fetch invoices" });
  }
});

// Paged, searchable list for the dashboard: ?take=&skip=&q=&type=  →  { data, total, stats }.
// stats cover everything that matches the search, not just the page.
router.get("/list", adminAuth, async (req, res) => {
  try {
    const take = Math.min(Math.max(parseInt(req.query.take) || 10, 1), 100);
    const skip = Math.max(parseInt(req.query.skip) || 0, 0);
    const q = String(req.query.q || "").trim();
    const type = ["CREATE", "UPDATE", "SUPPORT"].includes(req.query.type) ? req.query.type : undefined;

    const where = {
      ...(type && { type }),
      ...(q && {
        OR: [
          { client: { name: { contains: q, mode: "insensitive" } } },
          { client: { labName: { contains: q, mode: "insensitive" } } },
          { client: { phone: { contains: q, mode: "insensitive" } } },
          { Plan: { name: { contains: q, mode: "insensitive" } } },
          { note: { contains: q, mode: "insensitive" } },
        ],
      }),
    };

    const [data, total, revenue, byType] = await Promise.all([
      prisma.invoice.findMany({
        where,
        take,
        skip,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          type: true,
          price: true,
          note: true,
          createdAt: true,
          client: { select: { id: true, name: true, labName: true } },
          Plan: { select: { id: true, name: true, type: true } },
        },
      }),
      prisma.invoice.count({ where }),
      prisma.invoice.aggregate({ where, _sum: { price: true } }),
      prisma.invoice.groupBy({ by: ["type"], where, _count: { _all: true } }),
    ]);

    const count = (t) => byType.find((row) => row.type === t)?._count._all || 0;
    res.json({
      data,
      total,
      stats: { revenue: revenue._sum.price || 0, create: count("CREATE"), update: count("UPDATE") },
    });
  } catch (error) {
    console.error("Error listing invoices:", error);
    res.status(500).json({ error: "Could not fetch invoices" });
  }
});

router.get("/:id", adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const invoice = await prisma.invoice.findUnique({
      where: { id: parseInt(id) },
      select: {
        id: true,
        type: true,
        price: true,
        note: true,
        createdAt: true,
        client: {
          select: {
            id: true,
            name: true,
            labName: true,
            phone: true
          }
        },
        Plan: {
          select: {
            id: true,
            name: true,
            price: true
          }
        }
      }
    });
    if (!invoice) {
      return res.status(404).json({ error: "Invoice not found" });
    }
    res.json(invoice);
  } catch (error) {
    console.error("Error fetching invoice:", error);
    res.status(500).json({ error: "Could not fetch invoice" });
  }
});

router.post("/", adminAuth, async (req, res) => {
  try {
    const { type, price, clientId, planId, note } = req.body;

    if (!clientId || !planId || !type) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const plan = await prisma.plan.findUnique({
      where: { id: parseInt(planId) }
    });

    if (!plan) {
      return res.status(404).json({ error: "Plan not found" });
    }

    const client = await prisma.client.findUnique({
      where: { id: parseInt(clientId) }
    });

    if (!client) {
      return res.status(404).json({ error: "Client not found" });
    }

    const newInvoice = await prisma.invoice.create({
      data: {
        type,
        price: price ?? plan.price,
        note: note || null,
        client: {
          connect: { id: parseInt(clientId) }
        },
        Plan: {
          connect: { id: parseInt(planId) }
        }
      },
      include: {
        client: true,
        Plan: true
      }
    });

    res.json({ message: "Invoice created successfully", invoice: newInvoice });
  } catch (error) {
    console.error("Error creating invoice:", error);
    res.status(500).json({ error: "Could not create invoice" });
  }
});

// Update invoice
router.put("/:id", adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { type, price, clientId, planId, note } = req.body;
    const updatedInvoice = await prisma.invoice.update({
      where: { id: parseInt(id) },
      data: {
        type,
        price,
        clientId,
        planId,
        note,
      },
      select: {
        id: true,
        type: true,
        price: true,
        note: true,
        createdAt: true,
        client: {
          select: {
            id: true,
            name: true,
            labName: true
          }
        },
        Plan: {
          select: {
            id: true,
            name: true
          }
        }
      }
    });
    res.json(updatedInvoice);
  } catch (error) {
    console.error("Error updating invoice:", error);
    res.status(500).json({ error: "Could not update invoice" });
  }
});

// Delete invoice
router.delete("/:id", adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.invoice.delete({
      where: { id: parseInt(id) }
    });
    res.json({ message: "Invoice deleted successfully" });
  } catch (error) {
    console.error("Error deleting invoice:", error);
    res.status(500).json({ error: "Could not delete invoice" });
  }
});

module.exports = router;
