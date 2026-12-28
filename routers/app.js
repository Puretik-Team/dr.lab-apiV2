const express = require("express");
const clientAuth = require("../middleware/clientAuth");
const dayjs = require("dayjs");
const generateToken = require("../helper/generateToken");
const router = express.Router();
const prisma = require("../prisma/prismaClient");
const { sendOtp, sendFileMsg } = require("../helper/sendWhatsapp");
const { otpLimiter } = require("../middleware/rateLimit");
const { appAuthLog, recordAuthError } = require("../middleware/appAuthLog");
const newTestGroups = require("../helper/newTestGroups.json");
const { uploadToLinode, linodeUrl } = require("../helper/uploadToLinode");
const { requireSubscription, requirePaidPlan } = require("../middleware/requireSubscription");
const { loadAccess } = require("../helper/accountAccess");
const { subscriptionState } = require("../helper/subscription");
const { freeDevicePlace, takeDevicePlace, signedInElsewhere, SIGNED_IN_ELSEWHERE } = require("../helper/devicePlace");
const { syncMaxDevicesToUserCount } = require("../helper/syncMaxDevices");
const { desktopVersionOf, isAtLeast } = require("../helper/desktopVersion");
const { testOtp } = require("../helper/testOtp");

// After 5 wrong codes, the account can't sign in or ask for a code until 24 hours after its last code was sent.
const MAX_WRONG_CODES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const signInBlockedUntil = (user) => {
  const until = user.otpCreatedAt && new Date(new Date(user.otpCreatedAt).getTime() + DAY_MS);
  return user.otpCount >= MAX_WRONG_CODES && until > new Date() ? until : null;
};
const tooManyWrongCodes = (res, until) => {
  const hours = Math.max(1, Math.ceil((until - Date.now()) / (60 * 60 * 1000)));
  return res.status(429).json({
    error: `Too many wrong codes. Please try again in ${hours} hour${hours === 1 ? "" : "s"}.`,
    code: "TOO_MANY_TRIES",
  });
};

const isText = (value) => typeof value === "string" && value.trim() !== "";

// The oldest desktop version still allowed (MIN_APP_VERSION, like 1.3.0). Older apps show "Update required".
// Unset or unreadable means nobody is forced. No login: the app asks before anyone signs in.
router.get("/version", (req, res) => {
  const min = String(process.env.MIN_APP_VERSION || "").trim();
  if (min && !/^\d+\.\d+\.\d+$/.test(min)) console.error("MIN_APP_VERSION must look like 1.3.0, got:", min);
  res.json({ minVersion: /^\d+\.\d+\.\d+$/.test(min) ? min : null });
});

router.put("/update-client", clientAuth, async (req, res) => {
  try {
    // Lab info is only editable by the account owner. Client-side hides/
    // disables this form for non-owners, but that alone isn't real
    // authorization — enforce it here too. Legacy (pre-User) tokens have no
    // separate operator identity, so they're implicitly the owner, same as
    // before this check existed.
    if (!req.user.isLegacyToken && req.user.role !== "owner") {
      return res
        .status(403)
        .json({ error: "Only the lab owner can edit this information" });
    }

    const { labName, name, email, address } = req.body;
    const clientId = req.user.clientId;

    // Find client by ID only (from JWT token)
    let client = await prisma.client.findUnique({
      where: { id: parseInt(clientId) },
    });

    if (!client) {
      return res.status(404).json({ error: "Client not found" });
    }

    const updatedClient = await prisma.client.update({
      where: { id: client.id },
      data: {
        name: name || client.name,
        labName: labName || client.labName,
        email: email || client.email,
        address: address || client.address,
      },
    });

    res.status(200).json({ updatedClient });
  } catch (error) {
    console.error("Error updating client:", error);
    res.status(500).json({ error: "Could not update client" });
  }
});

router.post("/register", appAuthLog, async (req, res) => {
  const authLog = res.locals.appAuth;
  const { phone, labName, name, email, address, device, platform, code } =
    req.body ?? {};

  try {
    authLog.stage = "lookup_phone";
    const existingPhone = await prisma.client.findUnique({ where: { phone } });
    if (existingPhone) {
      authLog.clientId = existingPhone.id;
      authLog.outcome = "phone_already_registered";
      return res.status(400).json({ message: "Phone number already exists" });
    }

    authLog.stage = "recheck_phone";
    const existingUsername = await prisma.client.findUnique({
      where: { phone },
    });
    if (existingUsername) {
      authLog.outcome = "username_already_registered";
      return res.status(400).json({ message: "Username already exists" });
    }

    authLog.stage = "lookup_device";
    const existingDevice = await prisma.client.findUnique({
      where: { device },
    });
    if (existingDevice) {
      authLog.outcome = "device_already_registered";
      return res.status(400).json({ message: "Device already registered" });
    }

    authLog.stage = "lookup_free_plan";
    const plan = await prisma.plan.findUnique({
      where: { type: "FREE" },
    });
    if (!plan) {
      authLog.outcome = "free_plan_missing";
      return res.status(500).json({ error: "Could not process registration" });
    }

    authLog.stage = "create_client";
    const client = await prisma.client.create({
      data: {
        name,
        labName,
        phone,
        email,
        code,
        address,
        platform,
        isTestUpdated: true,
        printCount: 20,
        planId: plan.id,
      },
    });

    authLog.clientId = client.id;
    authLog.outcome = "client_created";
    res.status(200).json({
      success: true,
    });
  } catch (error) {
    recordAuthError(authLog, error);
    res.status(500).json({ error: "Could not process registration" });
  }
});

router.post("/verify-otp", appAuthLog, async (req, res) => {
  const authLog = res.locals.appAuth;
  try {
    const { otp, phone, device } = req.body ?? {};

    if (!otp || !phone) {
      authLog.outcome = "missing_phone_or_otp";
      return res
        .status(400)
        .json({ error: "OTP and phone number are required" });
    }
    if (!isText(phone) || !/^\d+$/.test(["string", "number"].includes(typeof otp) ? String(otp).trim() : "")) {
      authLog.outcome = "invalid_phone_or_otp";
      return res.status(400).json({ error: "Enter a valid phone number and code" });
    }

    authLog.stage = "lookup_user";
    const user = await prisma.user.findUnique({
      where: { phone },
    });

    if (!user) {
      authLog.outcome = "user_not_found";
      return res
        .status(400)
        .json({ error: "No registration found for this phone number" });
    }

    authLog.userId = user.id;
    authLog.clientId = user.clientId;
    authLog.stage = "validate_otp";
    const blockedUntil = signInBlockedUntil(user);
    if (blockedUntil) {
      authLog.outcome = "too_many_wrong_otps";
      return tooManyWrongCodes(res, blockedUntil);
    }
    if (!user.otp) {
      authLog.outcome = "no_active_otp";
      return res.status(400).json({ error: "This code is no longer valid. Please request a new code." });
    }
    if (user.otp !== parseInt(otp)) {
      // Each wrong code counts, also across new codes, so a code can't be guessed.
      const { otpCount } = await prisma.user.update({
        where: { id: user.id },
        data: { otpCount: { increment: 1 } },
        select: { otpCount: true },
      });
      if (otpCount >= MAX_WRONG_CODES) {
        await prisma.user.update({ where: { id: user.id }, data: { otp: null } });
        authLog.outcome = "too_many_wrong_otps";
        return tooManyWrongCodes(res, signInBlockedUntil({ ...user, otpCount }));
      }
      authLog.outcome = "invalid_otp";
      return res.status(400).json({ error: "Invalid OTP" });
    }

    const otpCreationTime = user.otpCreatedAt;
    const currentTime = new Date();
    const diffInMinutes = (currentTime - otpCreationTime) / (1000 * 60);

    if (diffInMinutes > 30) {
      authLog.outcome = "expired_otp";
      return res.status(400).json({
        error: "OTP expired. Please register again.",
      });
    }

    authLog.stage = "lookup_client";
    const client = await prisma.client.findUnique({ where: { id: user.clientId } });
    if (!client) {
      authLog.outcome = "client_not_found";
      return res.status(400).json({ error: "Client not found for this user" });
    }

    // Multi-device (sync-enabled) accounts register a Device row instead of
    // being locked to User.device. Legacy accounts keep the old behavior.
    let deviceRecord = null;
    if (client.syncEnabled && device) {
      authLog.stage = "check_device";
      const placed = await takeDevicePlace(client, device, user);
      if (placed.error === "elsewhere") {
        authLog.outcome = "signed_in_on_another_device";
        return res.status(403).json(SIGNED_IN_ELSEWHERE);
      }
      if (placed.error === "revoked") {
        authLog.outcome = "device_revoked";
        return res.status(403).json({
          error: "This device has been revoked. Contact the account owner.",
        });
      }
      if (placed.error === "limit") {
        authLog.outcome = "device_limit_reached";
        return res.status(403).json({
          error: `Device limit reached (${client.maxDevices}). Revoke another device first.`,
        });
      }
      deviceRecord = placed.device;
    }

    authLog.stage = "update_user";
    if (device) {
      // User.device is @unique — a physical device can only be tied to one
      // account at a time, so verifying OTP on a device that's still
      // stamped on a different (stale/abandoned) User row must release it
      // first, or this update 500s with a P2002 unique-constraint error.
      await prisma.user.updateMany({
        where: { device, NOT: { id: user.id } },
        data: { device: null },
      });
    }

    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: {
        otpCreatedAt: null,
        otp: null,
        otpCount: 0,
        device,
        isVerified: true,
      },
    });

    authLog.stage = "issue_token";
    const token = generateToken(
      updatedUser,
      deviceRecord ? { deviceId: deviceRecord.id } : {}
    );

    authLog.outcome = "otp_verified";
    return res.status(200).json({
      success: true,
      token,
    });
  } catch (error) {
    recordAuthError(authLog, error);
    res.status(500).json({ error: "Failed to verify OTP" });
  }
});

router.post("/resend-otp", appAuthLog, otpLimiter, async (req, res) => {
  const authLog = res.locals.appAuth;
  const { phone } = req.body ?? {};

  try {
    authLog.stage = "lookup_user";
    const user = await prisma.user.findUnique({
      where: { phone },
    });

    if (!user) {
      authLog.outcome = "user_not_found";
      return res.status(404).json({ error: "Client not found" });
    }

    authLog.userId = user.id;
    authLog.clientId = user.clientId;
    const codeBlockedUntil = signInBlockedUntil(user);
    if (codeBlockedUntil) {
      authLog.outcome = "too_many_wrong_otps";
      return tooManyWrongCodes(res, codeBlockedUntil);
    }

    authLog.stage = "save_otp";
    const otp = testOtp(phone) || Math.floor(100000 + Math.random() * 900000);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        otp,
        otpCreatedAt: dayjs().toISOString(),
        // Wrong codes from more than 24 hours ago no longer count.
        ...(!signInBlockedUntil({ ...user, otpCount: MAX_WRONG_CODES }) && { otpCount: 0 }),
      },
    });

    authLog.stage = "send_otp";
    try {
      Object.assign(authLog, await sendOtp(phone, otp, user.code));
    } catch (whatsappError) {
      authLog.outcome = "whatsapp_request_failed";
      recordAuthError(authLog, whatsappError);
      return res.status(500).json({ error: "Failed to send OTP via WhatsApp" });
    }

    res.status(200).json({
      success: true,
      message: "OTP resent successfully",
    });
  } catch (error) {
    recordAuthError(authLog, error);
    res.status(500).json({ error: "Could not resend OTP" });
  }
});

router.post("/logout", clientAuth, async (req, res) => {
  try {
    if (req.user.isLegacyToken) {
      // Old Client-based session — clear Client.device (legacy behavior).
      const existingClient = await prisma.client.findUnique({
        where: { id: parseInt(req.user.id) },
      });
      if (!existingClient) {
        return res.status(404).json({ error: "Client not found" });
      }
      await prisma.client.update({
        where: { id: existingClient.id },
        data: { device: null },
      });
    } else {
      const existingUser = await prisma.user.findUnique({
        where: { id: parseInt(req.user.id) },
      });
      if (!existingUser) {
        return res.status(404).json({ error: "User not found" });
      }
      await prisma.user.update({
        where: { id: existingUser.id },
        data: { device: null },
      });
    }

    // Signing out frees this PC's place in the lab, so the user can sign in on another PC. It does not
    // revoke the PC: signing in here again takes a free place as usual.
    await freeDevicePlace({ clientId: req.user.clientId, deviceId: req.user.deviceId });
    if (!req.user.isLegacyToken) await freeDevicePlace({ clientId: req.user.clientId, userId: req.user.id });

    res.json({ message: "Logout successful" });
  } catch (error) {
    console.error("Error removing device from user:", error);
    res.status(500).json({ error: "Could not remove device from user" });
  }
});

router.post("/user/v2", clientAuth, async (req, res) => {
  try {
    const clientId = req?.user?.clientId;
    const client = await prisma.client.findUnique({
      where: {
        id: parseInt(clientId, 10),
      },
      include: {
        Plan: true,
      },
    });

    if (!client || !client?.active) {
      return res.status(404).json({ error: "User unactive !." });
    }

    const now = dayjs();
    const lastActive = dayjs(client.lastActive);

    if (!client.lastActive || now.diff(lastActive, "minute") >= 15) {
      await prisma.client.update({
        where: { id: clientId },
        data: { lastActive: now.toISOString() },
      });
      // Client.lastActive is the lab's heartbeat; also stamp the specific
      // operator (User row) so "active operators" can be measured per-person,
      // not just per-lab. Legacy tokens have no User row to update.
      if (!req.user.isLegacyToken) {
        await prisma.user.update({
          where: { id: parseInt(req.user.id) },
          data: { lastActive: now.toISOString() },
        });
      }
    }

    // The desktop version this lab last opened the app with.
    const appVersion = desktopVersionOf(req);
    if (appVersion && appVersion !== client.appVersion) {
      await prisma.client.update({ where: { id: client.id }, data: { appVersion } });
      client.appVersion = appVersion;
    }

    if (!client?.isTestUpdated) {
      client.testGroups = JSON.stringify(newTestGroups);
      await prisma.client.update({
        where: { id: clientId },
        data: { isTestUpdated: true },
      });
    }

    // The operator's own identity (name/role), sourced from the JWT — null
    // for legacy tokens, which have no separate User row. Additive field so
    // existing consumers of this response are unaffected.
    const currentUser = req.user.isLegacyToken
      ? null
      : {
          id: req.user.id,
          name: req.user.fullName,
          role: req.user.role,
          username: req.user.username,
        };

    const { password, otp, otpCount, otpCreatedAt, ...appClient } = client;
    res.status(200).json({ ...appClient, currentUser });
  } catch (error) {
    console.error("Error removing device from user:", error);
    res.status(500).json({ error: "Could not get user data" });
  }
});

router.put("/user", clientAuth, async (req, res) => {
  try {
    const { name, username } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Name is required" });
    }
    const data = { name, username: username?.trim() || null };

    // Legacy accounts have no separate User row — their "profile" is the
    // Client row itself, the same field the old Account Info form already
    // edits, so this falls back to keep them working exactly as before.
    if (req.user.isLegacyToken) {
      const updated = await prisma.client.update({
        where: { id: req.user.clientId },
        data,
      });
      return res
        .status(200)
        .json({ success: true, name: updated.name, username: updated.username });
    }

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data,
    });

    res
      .status(200)
      .json({ success: true, name: updated.name, username: updated.username });
  } catch (error) {
    if (error.code === "P2002") {
      return res.status(400).json({ error: "Username already exists" });
    }
    console.error("Error updating user profile:", error);
    res.status(500).json({ error: "Could not update profile" });
  }
});

router.post("/user", clientAuth, async (req, res) => {
  try {
    const clientId = req?.user?.clientId;
    const client = await prisma.client.findUnique({
      where: {
        id: parseInt(clientId, 10),
      },
      include: {
        Plan: true,
      },
    });

    if (!client || !client?.active) {
      return res.status(404).json({ error: "User unactive !." });
    }

    const now = dayjs();
    const lastActive = dayjs(client.lastActive);

    if (!client.lastActive || now.diff(lastActive, "minute") >= 15) {
      await prisma.client.update({
        where: { id: clientId },
        data: { lastActive: now.toISOString() },
      });
      if (!req.user.isLegacyToken) {
        await prisma.user.update({
          where: { id: parseInt(req.user.id) },
          data: { lastActive: now.toISOString() },
        });
      }
    }

    // The desktop version this lab last opened the app with.
    const appVersion = desktopVersionOf(req);
    if (appVersion && appVersion !== client.appVersion) {
      await prisma.client.update({ where: { id: client.id }, data: { appVersion } });
      client.appVersion = appVersion;
    }

    const currentUser = req.user.isLegacyToken
      ? null
      : {
          id: req.user.id,
          name: req.user.fullName,
          role: req.user.role,
          username: req.user.username,
        };

    // What the account may do and whether to show a renew button: decided here, the app only follows it.
    // On failure the field is left out and the app keeps the last answer it had.
    const account = await loadAccess(req.user).catch((error) => {
      console.error("Could not load account access:", error);
      return null;
    });

    // Sync was switched on after this PC signed in, for example by paying: give the PC its place and a new
    // session now, so it syncs without signing in again. Only from 1.3.0: older apps can't keep the session.
    let token;
    const keepsSession = isAtLeast(appVersion, "1.3.0");
    if (client.syncEnabled && !req.user.deviceId && !req.user.isLegacyToken && req.user.device && account?.canSync && keepsSession) {
      const signedIn = await prisma.user.findUnique({ where: { id: Number(req.user.id) } });
      const placed = await takeDevicePlace(client, req.user.device, signedIn).catch((error) => {
        console.error("Could not give the PC a sync place:", error);
        return {};
      });
      const user = placed.device && (await prisma.user.findUnique({ where: { id: Number(req.user.id) } }));
      if (user) token = generateToken({ ...user, device: req.user.device }, { deviceId: placed.device.id });
    }

    const { password, otp, otpCount, otpCreatedAt, ...appClient } = client;
    res.status(200).json({
      ...appClient,
      // A token without a device can't sync until the next login on that PC, or until it saves `token`.
      syncEnabled: !!client.syncEnabled && (!!req.user.deviceId || !!token),
      ...(token && { token }),
      currentUser,
      canRenew: account?.canRenew ?? false,
      canLeaveLab: account?.canLeaveLab,
      ...(account && {
        // The account's own plan, also while it works in someone else's lab.
        Plan: account.billingLab.Plan,
        expiredAt: account.billingLab.expiredAt,
        subscription: {
          access: account.access,
          reason: account.reason,
          expiredAt: account.expiredAt,
          endsAt: account.endsAt,
          serverTime: new Date().toISOString(),
        },
      }),
    });
  } catch (error) {
    console.error("Error removing device from user:", error);
    res.status(500).json({ error: "Could not get user data" });
  }
});

router.post("/login", appAuthLog, otpLimiter, async (req, res) => {
  const authLog = res.locals.appAuth;
  const { phone, password, device, platform, code, name, labName, email, address } =
    req.body ?? {};

  if (!isText(phone)) {
    authLog.outcome = "invalid_phone";
    return res.status(400).json({ error: "Enter a valid phone number" });
  }

  try {
    authLog.stage = "lookup_user";
    let user = await prisma.user.findUnique({ where: { phone } });

    if (!user) {
      // No User account yet for this phone. Either migrate a legacy Client
      // ("Copy to User") or, if neither exists, create a fresh Client + its
      // owner User together — new users for an EXISTING lab are still
      // created only via the admin Dashboard, never here.
      authLog.stage = "lookup_client";
      const legacyClient = await prisma.client.findUnique({ where: { phone } });

      if (legacyClient) {
        authLog.clientId = legacyClient.id;
        authLog.stage = "create_owner";
        user = await prisma.user.create({
          data: {
            clientId: legacyClient.id,
            homeClientId: legacyClient.id,
            name: legacyClient.name,
            phone: legacyClient.phone,
            password: legacyClient.password,
            device: legacyClient.device,
            platform: legacyClient.platform,
            code: legacyClient.code,
            role: "owner",
          },
        });
        authLog.accountAction = "existing_client_owner_created";
      } else {
        authLog.stage = "lookup_free_plan";
        const plan = await prisma.plan.findUnique({ where: { type: "FREE" } });
        if (!plan) {
          authLog.outcome = "free_plan_missing";
          return res.status(500).json({ error: "Could not log in" });
        }

        authLog.stage = "create_client";
        const newClient = await prisma.client.create({
          data: {
            name: name || phone,
            labName,
            phone,
            email,
            address,
            platform,
            code,
            planId: plan.id,
          },
        });
        authLog.clientId = newClient.id;
        authLog.stage = "create_owner";
        user = await prisma.user.create({
          data: {
            clientId: newClient.id,
            homeClientId: newClient.id,
            name: name || phone,
            phone,
            device,
            platform,
            code,
            role: "owner",
          },
        });
        authLog.accountAction = "client_and_owner_created";
      }
    }

    authLog.userId = user.id;
    authLog.clientId = user.clientId;
    authLog.stage = "lookup_client";
    const client = await prisma.client.findUnique({ where: { id: user.clientId } });
    if (!client) {
      authLog.outcome = "client_not_found";
      return res.status(404).json({ error: "Client not found" });
    }

    // Sync-enabled accounts may log in from multiple devices; the limit is
    // enforced per-device in /verify-otp instead. Re-authenticating from the
    // SAME device (e.g. right after a legacy Client->User migration copied
    // over the old device id) is always allowed — only a genuinely
    // different device is blocked.
    authLog.stage = "check_device";
    if (
      !client.syncEnabled &&
      user.device &&
      user.device !== device &&
      !password &&
      password !== "true"
    ) {
      authLog.outcome = "already_logged_in_on_another_device";
      return res.status(400).json({
        error:
          "This account is already logged in from another device. Please log out from the existing device first.",
      });
    }
    if (client.syncEnabled && device && (await signedInElsewhere(client, device, user))) {
      authLog.outcome = "signed_in_on_another_device";
      return res.status(403).json(SIGNED_IN_ELSEWHERE);
    }

    const codeBlockedUntil = signInBlockedUntil(user);
    if (codeBlockedUntil) {
      authLog.outcome = "too_many_wrong_otps";
      return tooManyWrongCodes(res, codeBlockedUntil);
    }

    authLog.stage = "save_otp";
    const otp = testOtp(phone) || Math.floor(100000 + Math.random() * 900000);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        otp,
        otpCreatedAt: dayjs().toISOString(),
        // Wrong codes from more than 24 hours ago no longer count.
        ...(!signInBlockedUntil({ ...user, otpCount: MAX_WRONG_CODES }) && { otpCount: 0 }),
      },
    });

    authLog.stage = "send_otp";
    Object.assign(authLog, await sendOtp(phone, otp, user.code || client.code));

    res.status(200).json({ success: true });
  } catch (error) {
    if (authLog.stage === "send_otp") authLog.outcome = "whatsapp_request_failed";
    recordAuthError(authLog, error);
    res.status(500).json({ error: "Could not log in" });
  }
});

// Self-service "leave this lab" — called by the desktop app when an
// operator who was manually attached to a different lab's Client (support
// does this by hand — see User.homeClientId) wants to go back to the lab
// they actually belong to. This does NOT revoke the device, it only frees its place: it's the same
// operator on the same machine, just routed back to their home client.
// Legacy accounts (isLegacyToken — the Client row itself is the login
// identity, pre-User) have no such concept, since a Client can't be
// reassigned to another Client; they just release the single-device lock.
router.post("/leave-lab", clientAuth, async (req, res) => {
  try {
    if (!(await loadAccess(req.user)).canLeaveLab) {
      return res.status(403).json({ error: "The owner can't leave their own lab", code: "OWNER_CANNOT_LEAVE" });
    }

    if (req.user.isLegacyToken) {
      await prisma.client.update({
        where: { id: parseInt(req.user.clientId) },
        data: { device: null },
      });
      return res.status(200).json({ success: true });
    }

    const user = await prisma.user.findUnique({
      where: { id: parseInt(req.user.id) },
    });
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const home = await prisma.client.findUnique({
      where: { id: user.homeClientId || user.clientId },
      select: { phone: true },
    });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        device: null,
        clientId: user.homeClientId || user.clientId,
        // Back in its own lab (the one with its phone), the account is that lab's owner again.
        ...(home?.phone === user.phone && { role: "owner" }),
      },
    });
    await freeDevicePlace({ clientId: user.clientId, deviceId: req.user.deviceId });
    await freeDevicePlace({ clientId: user.clientId, userId: user.id });
    await syncMaxDevicesToUserCount(user.clientId);

    res.status(200).json({ success: true });
  } catch (error) {
    console.error("Error leaving lab:", error);
    res.status(500).json({ error: "Could not disconnect from lab" });
  }
});

router.get("/users", clientAuth, async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      where: { clientId: parseInt(req.user.clientId) },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        role: true,
        phone: true,
        username: true,
        device: true,
        isVerified: true,
        lastActive: true,
        createdAt: true,
        homeClientId: true,
      },
    });
    // Each account's subscription is that of its own lab, which can be another one than this.
    const clientId = parseInt(req.user.clientId);
    const labs = await prisma.client.findMany({
      where: { id: { in: users.map((u) => u.homeClientId || clientId) } },
      select: { id: true, expiredAt: true, Plan: true },
    });
    res.status(200).json({
      users: users.map(({ homeClientId, ...user }) => {
        const lab = labs.find((l) => l.id === (homeClientId || clientId));
        const state = subscriptionState(lab);
        const monthly = lab?.Plan?.type === "SUBSCRIPTION";
        return {
          ...user,
          subscription: {
            status: lab?.Plan?.type === "PAID" ? "full" : state,
            expiredAt: monthly ? lab.expiredAt : null,
          },
        };
      }),
    });
  } catch (error) {
    console.error("Error listing lab users:", error);
    res.status(500).json({ error: "Could not list users" });
  }
});

router.get("/devices", clientAuth, async (req, res) => {
  try {
    const devices = await prisma.device.findMany({
      where: { clientId: parseInt(req.user.clientId) },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        machineId: true,
        name: true,
        platform: true,
        lastSeenAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });
    res.status(200).json({ devices });
  } catch (error) {
    console.error("Error listing devices:", error);
    res.status(500).json({ error: "Could not list devices" });
  }
});

router.post("/devices/:id/revoke", clientAuth, async (req, res) => {
  try {
    const deviceId = parseInt(req.params.id);
    const device = await prisma.device.findUnique({ where: { id: deviceId } });

    // Scope to the caller's own account — never allow cross-client revocation.
    if (!device || device.clientId !== parseInt(req.user.clientId)) {
      return res.status(404).json({ error: "Device not found" });
    }

    await prisma.device.update({
      where: { id: deviceId },
      data: { revokedAt: new Date() },
    });

    res.status(200).json({ success: true });
  } catch (error) {
    console.error("Error revoking device:", error);
    res.status(500).json({ error: "Could not revoke device" });
  }
});

router.post("/devices/:id/rename", clientAuth, async (req, res) => {
  try {
    const deviceId = parseInt(req.params.id);
    const { name } = req.body;
    const device = await prisma.device.findUnique({ where: { id: deviceId } });

    if (!device || device.clientId !== parseInt(req.user.clientId)) {
      return res.status(404).json({ error: "Device not found" });
    }

    await prisma.device.update({
      where: { id: deviceId },
      data: { name: name || null },
    });

    res.status(200).json({ success: true });
  } catch (error) {
    console.error("Error renaming device:", error);
    res.status(500).json({ error: "Could not rename device" });
  }
});

router.post("/upload-pdf", clientAuth, requirePaidPlan, async (req, res) => {
  try {
    const { phone } = req.body;

    if (!phone) {
      return res.status(501).json({ error: "Phone is requierd!." });
    }
    const pdfUrl = await uploadToLinode(req.files, phone);
    if (!pdfUrl) {
      return res.status(501).json({ error: "Uploading Error!." });
    }
    res.status(200).send({
      pdfUrl: `https://drlab.app/pdf/${pdfUrl.replace("files/", "")}`,
    });
  } catch (error) {
    console.error("Error Uploading : ", error);
    res.status(500).json({ error: "Error Uploading" });
  }
});

router.post("/whatsapp-message", clientAuth, requirePaidPlan, async (req, res) => {
  const { phone, name } = req.body;
  const clientId = req.user.clientId;
  const client = await prisma.client.findUnique({
    where: { id: parseInt(clientId) },
  });

  if (!client) {
    return res.status(404).json({ error: "Client not found" });
  }

  if (client?.balance < client?.whatsappMsgPrice) {
    return res.status(500).json({ error: "Your Balance not enough!." });
  }

  const result = await sendFileMsg(
    phone,
    name,
    client?.labName,
    req.files,
    client?.code
  );
  if (!result?.success) {
    return res.status(500).json({ success: false, message: result?.error });
  }

  await prisma.whatsapp.create({
    data: {
      name,
      labName: client?.labName,
      receiverPhone: phone,
      senderPhone: result?.senderId,
      clientId: parseInt(clientId),
      fileName: result?.url,
      createdAt: dayjs().toISOString(),
    },
  });

  await prisma.client.update({
    where: { id: parseInt(clientId) },
    data: {
      balance: {
        decrement: client?.whatsappMsgPrice,
      },
    },
  });

  res.status(200).json({ message: result?.message, success: true });
});

// Report-template catalog the desktop app lists in its design picker. Only
// published designs; configJson is the app's own template format and is
// re-normalized by the app on download.
router.get("/templates", clientAuth, requireSubscription, async (req, res) => {
  try {
    const templates = await prisma.template.findMany({
      where: { isPublished: true },
      select: {
        id: true,
        name: true,
        description: true,
        category: true,
        language: true,
        pageSize: true,
        orientation: true,
        schemaVersion: true,
        version: true,
        isFree: true,
        legacyKey: true,
        sortOrder: true,
        configJson: true,
        updatedAt: true,
      },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    });
    res.json(templates);
  } catch (error) {
    console.error("Error fetching template catalog:", error);
    res.status(500).json({ error: "Could not fetch templates" });
  }
});

module.exports = router;
