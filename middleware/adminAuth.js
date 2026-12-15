const jwt = require("jsonwebtoken");

const JWT_SECRET = process.env.JWT_SECRET; // Replace with your actual secret

const adminAuth = (req, res, next) => {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];
  if (token == null) return res.sendStatus(401);

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(403).json({ error: "JWT token has expired" });
      } else {
        return res.sendStatus(403);
      }
    }
    // Lab (customer) tokens are signed with the same secret, so a valid signature alone doesn't make an admin.
    if (user.type !== "admin") return res.sendStatus(403);
    req.user = user;
    next();
  });
};

module.exports = adminAuth;
