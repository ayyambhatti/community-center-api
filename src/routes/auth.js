const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { query, withTransaction } = require("../config/db");
const env = require("../config/env");
const { requireAuth } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const {
  generateId,
  formatTimeLabel,
  getIstDateISO,
  getIstTimeLabel,
  getSystemSettings,
  recordActivity,
} = require("../utils/audit");
const { mapUser } = require("../utils/formatters");
const { calculateDistanceMeters, isWithinGeofence } = require("../utils/geofence");
const { ensureModule5AndFinanceSchema } = require("../utils/schemaEnsure");

const router = express.Router();
const ALLOWED_SELF_REGISTER_ROLES = new Set(["Manager", "Accountant", "Staff"]);

function extractClientIp(req) {
  const rawForwarded =
    req.body?.clientIp ||
    req.headers["x-forwarded-for"] ||
    req.headers["x-real-ip"] ||
    req.ip ||
    "";
  const first = String(rawForwarded).split(",")[0].trim();
  return first ? first.replace(/^::ffff:/, "").slice(0, 64) : null;
}

router.post(
  "/login",
  asyncHandler(async (req, res) => {
    const rawUserId = typeof req.body?.userId === "string" ? req.body.userId : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const keepMeSignedIn = Boolean(req.body?.keepMeSignedIn);
    const trimmedUserId = rawUserId.trim().toLowerCase();

    if (!trimmedUserId || !password) {
      return res.status(400).json({
        success: false,
        message: "User ID and password are required.",
      });
    }

    const rows = await query(
      "SELECT id, user_id, name, role, password_hash, last_login, active, approval_status FROM users WHERE LOWER(user_id) = ? LIMIT 1",
      [trimmedUserId]
    );

    const user = rows[0];
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "User ID or password is incorrect.",
      });
    }

    const matches = await bcrypt.compare(password, user.password_hash);
    if (!matches) {
      return res.status(401).json({
        success: false,
        message: "User ID or password is incorrect.",
      });
    }

    if (user.approval_status === "Pending") {
      return res.status(403).json({
        success: false,
        code: "PENDING_APPROVAL",
        message: "Your login account is waiting for Admin approval.",
      });
    }

    if (user.approval_status === "Rejected") {
      return res.status(403).json({
        success: false,
        code: "ACCOUNT_REJECTED",
        message: "Your login request was rejected by Admin.",
      });
    }

    if (!user.active) {
      return res.status(403).json({
        success: false,
        code: "ACCOUNT_DISABLED",
        message: "This account is currently deactivated. Contact Admin.",
      });
    }

    const isNonAdmin = String(user.role || "").toLowerCase() !== "admin";
    const settings = await getSystemSettings();
    const gpsRequired = isNonAdmin && Boolean(settings.require_gps_for_check_in);

    const rawLat = req.body?.latitude;
    const rawLon = req.body?.longitude;
    const hasCoords =
      Boolean(req.body?.gpsGranted) &&
      rawLat !== undefined &&
      rawLat !== null &&
      rawLon !== undefined &&
      rawLon !== null &&
      Number.isFinite(Number(rawLat)) &&
      Number.isFinite(Number(rawLon));

    if (gpsRequired && !hasCoords) {
      return res.status(200).json({
        success: false,
        requiresLocation: true,
        code: "LOCATION_REQUIRED",
        message: "Location permission is required to sign in as Manager or Staff.",
      });
    }

    let loginDistanceLabel = "";
    if (hasCoords) {
      const numLat = Number(rawLat);
      const numLon = Number(rawLon);
      const distMeters = calculateDistanceMeters(
        numLat,
        numLon,
        Number(settings.geofence_latitude),
        Number(settings.geofence_longitude)
      );
      const radiusMeters = Number(settings.geofence_radius_meters || 200);
      const inFence = isWithinGeofence(distMeters, radiusMeters);
      const gpsLabel = `GPS ${numLat.toFixed(6)}, ${numLon.toFixed(6)}`;

      if (gpsRequired && !inFence) {
        const distLabel =
          distMeters >= 1000 ? `${(distMeters / 1000).toFixed(2)} km` : `${distMeters}m`;
        await withTransaction(async (conn) => {
          await recordActivity(conn, {
            userLabel: `${user.name} (${user.role})`,
            module: "User",
            action: `Blocked off-site login (${user.user_id})`,
            detail: `Blocked sign-in for "${user.user_id}" — ${distLabel} away (limit ${radiusMeters}m · ${gpsLabel}).`,
            category: "Approvals",
            alertTitle: `Blocked Off-Site Login — ${user.name} (${user.role})`,
            alertDetail: `${user.user_id} tried to sign in ${distLabel} away (limit ${radiusMeters}m · ${gpsLabel})`,
            href: "/audit-logs",
            forceAudience: "admin",
            actorUserId: user.user_id,
            actorRole: user.role,
          });
        });

        return res.status(403).json({
          success: false,
          code: "OUTSIDE_GEOFENCE",
          distanceMeters: distMeters,
          radiusMeters,
          message: `Login denied: you are ${distLabel} away from the community centre premises (allowed radius: ${radiusMeters}m). Sign in is only allowed from inside the premises.`,
        });
      }

      loginDistanceLabel = inFence
        ? ` (${distMeters}m · inside premises · ${gpsLabel})`
        : ` (${distMeters}m away · OUTSIDE premises, limit ${radiusMeters}m · ${gpsLabel})`;
    }

    const lastLogin = formatTimeLabel();
    const sessionId = generateId("sess");
    const deviceId =
      typeof req.body?.deviceId === "string" && req.body.deviceId.trim()
        ? req.body.deviceId.trim().slice(0, 80)
        : null;
    const deviceLabel =
      typeof req.body?.deviceLabel === "string" && req.body.deviceLabel.trim()
        ? req.body.deviceLabel.trim().slice(0, 160)
        : null;
    const userAgent =
      typeof req.body?.userAgent === "string" && req.body.userAgent.trim()
        ? req.body.userAgent.trim().slice(0, 255)
        : String(req.headers["user-agent"] || "").slice(0, 255) || null;
    const clientIp = extractClientIp(req);
    const numLoginLat = hasCoords ? Number(rawLat) : null;
    const numLoginLon = hasCoords ? Number(rawLon) : null;
    const now = new Date();
    const expiresInDays = keepMeSignedIn ? 30 : 1;
    const expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);

    await ensureModule5AndFinanceSchema();
    await withTransaction(async (conn) => {
      await conn.execute("UPDATE users SET last_login = ? WHERE id = ?", [lastLogin, user.id]);
      await conn.execute(
        `INSERT INTO user_sessions (
          id, user_db_id, user_id, name, role,
          device_id, device_label, ip_address, user_agent,
          latitude, longitude, last_seen_at, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sessionId,
          user.id,
          user.user_id,
          user.name,
          user.role,
          deviceId,
          deviceLabel,
          clientIp,
          userAgent,
          numLoginLat,
          numLoginLon,
          now,
          now,
          expiresAt,
        ]
      );
      await recordActivity(conn, {
        userLabel: `${user.name} (${user.role})`,
        module: "User",
        action: `Signed in (${user.user_id})`,
        detail: `User "${user.user_id}" signed in at ${lastLogin}${loginDistanceLabel}${deviceLabel ? ` · ${deviceLabel}` : ""}${clientIp ? ` · IP ${clientIp}` : ""}.`,
        category: "Approvals",
        alertTitle: user.role === "Admin" ? undefined : `Login Alert — ${user.name} (${user.role})`,
        alertDetail: `${user.user_id} signed in at ${lastLogin}${loginDistanceLabel}`,
        href: "/audit-logs",
        forceAudience: "admin",
        actorUserId: user.user_id,
        actorRole: user.role,
      });
    });

    const token = jwt.sign(
      {
        sub: user.id,
        userId: user.user_id,
        name: user.name,
        role: user.role,
        sid: sessionId,
      },
      env.jwt.secret,
      {
        expiresIn: keepMeSignedIn ? env.jwt.rememberExpiresIn : env.jwt.expiresIn,
      }
    );

    return res.json({
      success: true,
      token,
      sessionId,
      role: user.role.toLowerCase(),
      user: mapUser({ ...user, last_login: lastLogin }),
      message: "Login successful",
    });
  })
);

router.post(
  "/logout",
  requireAuth,
  asyncHandler(async (req, res) => {
    const logoutTime = formatTimeLabel();
    const todayISO = getIstDateISO();
    const attendanceCheckOutTime = getIstTimeLabel();
    const userLabel = `${req.user.name || req.user.userId} (${req.user.role || "Staff"})`;
    const isAdmin = String(req.user.role || "").toLowerCase() === "admin";
    const isGeofenceTimeout = req.body?.reason === "geofence_timeout";
    const distanceMeters = Number.isFinite(Number(req.body?.distanceMeters))
      ? Math.round(Number(req.body.distanceMeters))
      : null;
    const radiusMeters = Number.isFinite(Number(req.body?.radiusMeters))
      ? Math.round(Number(req.body.radiusMeters))
      : null;
    const logoutLat = Number(req.body?.latitude);
    const logoutLon = Number(req.body?.longitude);
    const hasLogoutCoords =
      req.body?.latitude !== undefined &&
      req.body?.latitude !== null &&
      req.body?.longitude !== undefined &&
      req.body?.longitude !== null &&
      Number.isFinite(logoutLat) &&
      Number.isFinite(logoutLon);
    const logoutGpsText = hasLogoutCoords
      ? ` · GPS ${logoutLat.toFixed(6)}, ${logoutLon.toFixed(6)}`
      : "";

    await withTransaction(async (conn) => {
      if (req.user.sid) {
        await conn.execute(
          "UPDATE user_sessions SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL",
          [new Date(), req.user.userId || "self", req.user.sid]
        );
      }
      // Automatically punch out any open attendance check-in for this user when logging out
      const [openAttendance] = await conn.execute(
        `SELECT id, date_iso, name, staff_id FROM staff_attendance_logs
         WHERE (staff_id = ? OR LOWER(user_id) = LOWER(?) OR LOWER(name) = LOWER(?))
           AND (check_out_time IS NULL OR check_out_time IN ('', '-', '—'))`,
        [req.user.id, req.user.userId || "", req.user.name || ""]
      );

      let autoCheckedOutCount = 0;
      let checkedOutToday = false;
      if (openAttendance.length > 0) {
        for (const attRow of openAttendance) {
          const isToday = attRow.date_iso === todayISO;
          const outLabel = isToday ? attendanceCheckOutTime : "Auto-closed";
          await conn.execute(
            "UPDATE staff_attendance_logs SET check_out_time = ? WHERE id = ?",
            [outLabel, attRow.id]
          );
          if (isToday) checkedOutToday = true;
          autoCheckedOutCount++;
        }
        if (checkedOutToday) {
          await conn.execute(
            "UPDATE staff_attendance SET check_out_time = ? WHERE name = ? OR id = ?",
            [attendanceCheckOutTime, req.user.name || req.user.userId, req.user.id]
          );
        }
      }

      const autoCheckoutNote =
        autoCheckedOutCount > 0
          ? ` · Auto-checked out attendance at ${attendanceCheckOutTime}`
          : "";

      await recordActivity(conn, {
        userLabel,
        module: "User",
        action: isGeofenceTimeout
          ? `Auto-logged out — out of premises 15 min (${req.user.userId})`
          : `Signed out (${req.user.userId})`,
        detail: isGeofenceTimeout
          ? `User "${req.user.userId}" was automatically logged out at ${logoutTime} after staying outside premises for 15 minutes${
              distanceMeters !== null
                ? ` (${distanceMeters}m away${radiusMeters !== null ? `, limit ${radiusMeters}m` : ""})`
                : " (GPS unavailable/denied)"
            }${logoutGpsText}${autoCheckoutNote}.`
          : `User "${req.user.userId}" signed out at ${logoutTime}${autoCheckoutNote}.`,
        category: isGeofenceTimeout ? "Attendance" : "Approvals",
        alertTitle: isAdmin
          ? undefined
          : isGeofenceTimeout
            ? `Auto-Logout (Out of Premises) — ${userLabel}`
            : `Logout Alert — ${userLabel}`,
        alertDetail: isGeofenceTimeout
          ? `Out of premises > 15 min${distanceMeters !== null ? ` · ${distanceMeters}m away` : ""}${logoutGpsText}${autoCheckoutNote} · ${logoutTime}`
          : `${req.user.userId} signed out at ${logoutTime}${autoCheckoutNote}`,
        href: "/audit-logs",
        forceAudience: "admin",
        actorUserId: req.user.userId,
        actorRole: req.user.role,
      });
    });

    return res.json({ success: true, message: "Logged out" });
  })
);

/**
 * Self-service login / access request: always lands as Pending until Admin approves.
 */
router.post(
  "/register",
  asyncHandler(async (req, res) => {
    const rawUserId = typeof req.body?.userId === "string" ? req.body.userId : "";
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const requestedRole = typeof req.body?.role === "string" ? req.body.role.trim() : "Staff";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const cleanUserId = rawUserId.trim().toLowerCase();

    if (!cleanUserId || !name || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "User ID, full name, and a password of at least 6 characters are required.",
      });
    }

    if (!ALLOWED_SELF_REGISTER_ROLES.has(requestedRole)) {
      return res.status(403).json({
        success: false,
        message: "Self-registration is only permitted for Manager, Accountant, or Staff roles.",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const id = generateId("u");
    const settings = await getSystemSettings();
    const needsApproval = Boolean(settings.require_user_admin_approval);

    await withTransaction(async (conn) => {
      await conn.execute(
        `INSERT INTO users (id, user_id, name, role, password_hash, last_login, active, approval_status)
         VALUES (?, ?, ?, ?, ?, 'Never', ?, ?)`,
        [
          id,
          cleanUserId,
          name,
          requestedRole,
          passwordHash,
          needsApproval ? 0 : 1,
          needsApproval ? "Pending" : "Approved",
        ]
      );

      if (needsApproval) {
        await conn.execute(
          `INSERT INTO approvals (id, type, title, detail, amount_label, requester, reference_no, status)
           VALUES (?, 'User Access', ?, ?, ?, ?, ?, 'Pending')`,
          [
            generateId("apr"),
            `New Login Request — ${name} (${cleanUserId})`,
            `Requested role: ${requestedRole}. Cannot log in until approved by Admin.`,
            requestedRole,
            name,
            cleanUserId,
          ]
        );
      }

      await recordActivity(conn, {
        userLabel: cleanUserId,
        module: "User",
        action: `New login requested (${cleanUserId})`,
        detail: `${name} (${requestedRole}) — ${needsApproval ? "Awaiting Admin approval" : "Auto-approved"}`,
        category: "Approvals",
        alertTitle: `New Login Approval Needed — ${name}`,
        alertDetail: `User ID "${cleanUserId}" requested ${requestedRole} access.`,
        href: "/approvals",
        forceAudience: "admin",
        actorUserId: cleanUserId,
      });
    });

    return res.status(202).json({
      success: true,
      approvalStatus: needsApproval ? "Pending" : "Approved",
      message: needsApproval
        ? "Account request submitted. You can sign in once Admin approves it."
        : "Account created successfully.",
    });
  })
);

/**
 * Forgot password request: notifies Admin to review and reset the password.
 */
router.post(
  "/forgot-password",
  asyncHandler(async (req, res) => {
    const cleanUserId = typeof req.body?.userId === "string" ? req.body.userId.trim().toLowerCase() : "";
    const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
    if (!cleanUserId) {
      return res.status(400).json({ success: false, message: "User ID is required." });
    }

    const rows = await query("SELECT id, user_id, name, role FROM users WHERE LOWER(user_id) = ? LIMIT 1", [
      cleanUserId,
    ]);
    const user = rows[0];

    if (user) {
      await withTransaction(async (conn) => {
        await conn.execute(
          `INSERT INTO approvals (id, type, title, detail, amount_label, requester, reference_no, status)
           VALUES (?, 'Password Reset', ?, ?, ?, ?, ?, 'Pending')`,
          [
            generateId("apr"),
            `Password Reset Request — ${user.name}`,
            `User ID: ${user.user_id} (${user.role})${note ? ` · Note: ${note}` : ""}`,
            "Password Reset",
            user.name,
            user.user_id,
          ]
        );

        await recordActivity(conn, {
          userLabel: user.user_id,
          module: "User",
          action: `Password reset requested (${user.user_id})`,
          detail: `${user.name} requested an Admin password reset.`,
          category: "Approvals",
          alertTitle: `Password Reset Request — ${user.user_id}`,
          alertDetail: `Open Users Management to set a new password for ${user.name}.`,
          href: "/users",
          forceAudience: "admin",
          actorUserId: user.user_id,
          actorRole: user.role,
        });
      });
    }

    return res.json({
      success: true,
      message: "If your User ID exists, Admin has been notified to reset your password.",
    });
  })
);

router.post(
  "/change-password",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword || String(newPassword).length < 6) {
      return res.status(400).json({
        success: false,
        message: "Current password and a new password (min 6 characters) are required.",
      });
    }

    const rows = await query("SELECT id, user_id, name, password_hash FROM users WHERE id = ? LIMIT 1", [
      req.user.id,
    ]);
    const user = rows[0];
    if (!user) {
      return res.status(404).json({ success: false, message: "Account not found" });
    }

    const valid = await bcrypt.compare(currentPassword, user.password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, message: "Current password is incorrect." });
    }

    const nextHash = await bcrypt.hash(newPassword, 10);
    await withTransaction(async (conn) => {
      await conn.execute("UPDATE users SET password_hash = ? WHERE id = ?", [nextHash, user.id]);
      await recordActivity(conn, {
        userLabel: user.name,
        module: "User",
        action: `Changed own password (${user.user_id})`,
        detail: "Password updated via account settings.",
        category: "Approvals",
        href: "/audit-logs",
        forceAudience: "admin",
        actorUserId: user.user_id,
        actorRole: user.role,
      });
    });

    return res.json({ success: true, message: "Password updated successfully." });
  })
);

router.get(
  "/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await query(
      "SELECT id, user_id, name, role, last_login, active, approval_status FROM users WHERE id = ? LIMIT 1",
      [req.user.id]
    );
    const user = rows[0];
    if (!user || !user.active || user.approval_status !== "Approved") {
      return res.status(401).json({ success: false, message: "Account not active or not approved" });
    }
    return res.json({ success: true, user: mapUser(user), sessionId: req.user.sid || null });
  })
);

router.post(
  "/ping-session",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!req.user.sid) {
      return res.json({ success: true, updated: false });
    }
    const clientIp = extractClientIp(req);
    const deviceId =
      typeof req.body?.deviceId === "string" && req.body.deviceId.trim()
        ? req.body.deviceId.trim().slice(0, 80)
        : null;
    const deviceLabel =
      typeof req.body?.deviceLabel === "string" && req.body.deviceLabel.trim()
        ? req.body.deviceLabel.trim().slice(0, 160)
        : null;
    const rawLat = req.body?.latitude;
    const rawLon = req.body?.longitude;
    const hasCoords =
      rawLat !== undefined &&
      rawLat !== null &&
      rawLon !== undefined &&
      rawLon !== null &&
      Number.isFinite(Number(rawLat)) &&
      Number.isFinite(Number(rawLon));

    await query(
      `UPDATE user_sessions
       SET last_seen_at = ?,
           ip_address = COALESCE(?, ip_address),
           device_id = COALESCE(?, device_id),
           device_label = COALESCE(?, device_label),
           latitude = COALESCE(?, latitude),
           longitude = COALESCE(?, longitude)
       WHERE id = ? AND revoked_at IS NULL`,
      [
        new Date(),
        clientIp,
        deviceId,
        deviceLabel,
        hasCoords ? Number(rawLat) : null,
        hasCoords ? Number(rawLon) : null,
        req.user.sid,
      ]
    );
    return res.json({ success: true, updated: true });
  })
);

module.exports = router;
