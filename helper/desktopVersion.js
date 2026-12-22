/** The Dr.Lab desktop version in a request's user agent ("lab-beta/1.3.0"), or undefined. Every build sends it. */
const desktopVersionOf = (req) => req.get("user-agent")?.match(/\blab-beta\/(\d+\.\d+\.\d+)\b/)?.[1];

/** Is version `a` ("1.3.0") the same as or newer than `b`? */
const isAtLeast = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v || "0").split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return true;
};

module.exports = { desktopVersionOf, isAtLeast };
