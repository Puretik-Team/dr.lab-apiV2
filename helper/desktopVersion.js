/** The Dr.Lab desktop version in a request's user agent ("lab-beta/1.3.0"), or undefined. Every build sends it. */
const desktopVersionOf = (req) => req.get("user-agent")?.match(/\blab-beta\/(\d+\.\d+\.\d+)\b/)?.[1];

module.exports = { desktopVersionOf };
