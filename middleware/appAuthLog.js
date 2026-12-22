const { randomUUID } = require("node:crypto");
const { desktopVersionOf } = require("../helper/desktopVersion");

function appAuthLog(req, res, next) {
  const startedAt = Date.now();
  const requestId = randomUUID();
  const { phone, device } = req.body ?? {};
  const phoneDigits = typeof phone === "string" ? phone.replace(/\D/g, "") : "";
  const desktopVersion = desktopVersionOf(req);
  const details = { stage: "received" };

  res.locals.appAuth = details;
  res.set("X-Request-ID", requestId);

  res.once("close", () => {
    const completed = res.writableFinished;
    const status = completed ? res.statusCode : null;
    const outcome = !completed ? "connection_closed"
      : status === 429 ? "rate_limited"
      : details.outcome ?? (status >= 400 ? "failed" : "success");

    console.log(JSON.stringify({
      event: "app_auth_request",
      timestamp: new Date(startedAt).toISOString(),
      requestId,
      route: req.route.path,
      status,
      durationMs: Date.now() - startedAt,
      desktopVersion,
      phoneLast4: phoneDigits.length > 4 ? phoneDigits.slice(-4) : undefined,
      hasPhone: phone != null && phone !== "",
      hasDevice: device != null && device !== "",
      ...details,
      outcome,
    }));
  });

  next();
}

function recordAuthError(details, error) {
  details.errorType = error?.name;
  details.errorCode = error?.code;
  details.providerStatus = error?.providerStatus;
}

module.exports = { appAuthLog, recordAuthError };
