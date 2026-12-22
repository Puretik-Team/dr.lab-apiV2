const jwt = require("jsonwebtoken");
const prisma = require("../prisma/prismaClient");

// Tokens last a year and name a lab. An account that left that lab, or was moved, must sign in again.
const stillInLab = async ({ id, clientId }) => {
  const user = await prisma.user.findUnique({ where: { id: Number(id) }, select: { clientId: true } });
  return user?.clientId === Number(clientId);
};

const authMiddleware = async (req, res, next) => {
  // console.log("Incoming request:", {
  //   method: req.method,
  //   url: req.url,
  //   headers: req.headers,
  //   body: req.body,
  // });

  const token = req.header("Authorization")?.replace("Bearer ", "");

  if (!token) {
    // console.log("Access denied. No token provided.");
    return res.status(401).json({ error: "Access denied. No token provided." });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (!decoded.id || !decoded.phone) {
      // console.log("Invalid token payload.");
      return res.status(400).json({ error: "Invalid token payload." });
    }

    req.user = decoded;
    // New (User-based) tokens carry clientId explicitly. Legacy (Client-based)
    // tokens don't — for those, `id` IS the Client's own id, so fall back to
    // it. This keeps every already-issued token working unchanged; the
    // desktop app is responsible for detecting isLegacyToken client-side and
    // forcing a fresh login through the new User-based flow.
    req.user.isLegacyToken = decoded.clientId == null;
    req.user.clientId = decoded.clientId ?? decoded.id;
  } catch (error) {
    console.error("Error verifying token:", error);
    return res.status(400).json({ error: "Invalid token." });
  }

  try {
    if (!req.user.isLegacyToken && !(await stillInLab(req.user))) {
      // What every released app already understands: 401 stops sync, 404 on /app/user signs it out.
      const status = req.baseUrl.endsWith("/sync") ? 401 : 404;
      return res.status(status).json({ error: "You are no longer in this lab. Please sign in again.", code: "NOT_IN_LAB" });
    }
  } catch (error) {
    console.error("Error checking the lab of a token:", error);
    return res.status(500).json({ error: "Could not check the account" });
  }
  next();
};

module.exports = authMiddleware;
