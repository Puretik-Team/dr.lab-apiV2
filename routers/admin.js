const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const prisma = require("../prisma/prismaClient");
const adminAuth = require("../middleware/adminAuth");
const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET;

const adminSelect = {
  id: true,
  name: true,
  username: true,
  createdAt: true,
};

// Disabled for now. Add adminAuth before turning it back on.
// router.post("/register", async (req, res) => {
//   const { name, username, password } = req.body;
//   try {
//     if (!username || !password) {
//       return res.status(400).json({ error: "Username and password are required" });
//     }
//     const hashedPassword = await bcrypt.hash(password, 10);
//     const admin = await prisma.admin.create({
//       data: { name, username, password: hashedPassword },
//       select: adminSelect,
//     });
//     res.json(admin);
//   } catch (error) {
//     if (error.code === "P2002") {
//       return res.status(400).json({ error: "Username already exists" });
//     }
//     res.status(500).json({ error: error.message });
//   }
// });

// Admin login is two steps: password, then a one-time code.
// TEST MODE: the code is always ADMIN_OTP_CODE (default "000000"). Replace
// `expectedOtp` with a generated + delivered code before going live.
const OTP_STEP_TTL = "5m";
const expectedOtp = () => process.env.ADMIN_OTP_CODE || "000000";

router.post("/login", async (req, res) => {
  const { username, password } = req.body;
  try {
    const admin = await prisma.admin.findUnique({ where: { username } });
    if (admin && (await bcrypt.compare(password, admin.password))) {
      // Not a session token: adminAuth rejects it (type is "admin-otp").
      const otpToken = jwt.sign(
        { id: admin.id, username: admin.username, type: "admin-otp" },
        JWT_SECRET,
        { expiresIn: OTP_STEP_TTL }
      );
      res.json({ message: "Verification code required", otpRequired: true, otpToken });
    } else {
      res.status(401).json({ error: "Invalid username or password" });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post("/verify-otp", async (req, res) => {
  const { otpToken, code } = req.body;
  try {
    let payload;
    try {
      payload = jwt.verify(otpToken, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: "Verification expired. Please sign in again." });
    }
    if (payload.type !== "admin-otp") {
      return res.status(401).json({ error: "Invalid verification step" });
    }
    if (String(code || "") !== expectedOtp()) {
      return res.status(401).json({ error: "Invalid verification code" });
    }
    const token = jwt.sign(
      {
        id: payload.id,
        username: payload.username,
        type: "admin", // required by middleware/adminAuth.js
      },
      JWT_SECRET,
      { expiresIn: "1y" }
    );
    res.json({ message: "Login successful", token });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/me", adminAuth, async (req, res) => {
  try {
    const admin = await prisma.admin.findUnique({
      where: { id: req.user.id },
      select: adminSelect,
    });
    if (!admin) {
      return res.status(404).json({ error: "Admin not found" });
    }
    res.json(admin);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put("/me", adminAuth, async (req, res) => {
  try {
    const { name } = req.body;
    if (name === undefined) {
      return res.status(400).json({ error: "Name is required" });
    }

    const admin = await prisma.admin.update({
      where: { id: req.user.id },
      data: { name: name?.trim() || null },
      select: adminSelect,
    });
    res.json(admin);
  } catch (error) {
    if (error.code === "P2025") {
      return res.status(404).json({ error: "Admin not found" });
    }
    res.status(500).json({ error: error.message });
  }
});

router.put("/password", adminAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "Current and new password are required" });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: "New password must be at least 6 characters" });
    }

    const admin = await prisma.admin.findUnique({ where: { id: req.user.id } });
    if (!admin) {
      return res.status(404).json({ error: "Admin not found" });
    }

    const valid = await bcrypt.compare(currentPassword, admin.password);
    if (!valid) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.admin.update({
      where: { id: req.user.id },
      data: { password: hashedPassword },
    });

    res.json({ message: "Password updated successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
