const jwt = require("jsonwebtoken");
const env = require("../config/env");
const { query } = require("../config/db");

/**
 * Extracts Bearer token from Authorization header.
 */
function extractToken(req) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) {
    return header.slice(7).trim();
  }
  return null;
}

/**
 * Verifies JWT signature + active DB session (`sid`) and attaches req.user.
 */
async function requireAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }

  let payload;
  try {
    payload = jwt.verify(token, env.jwt.secret);
  } catch {
    return res.status(401).json({ success: false, message: "Invalid or expired session token" });
  }

  if (payload.sid) {
    try {
      const now = new Date();
      const sessionRows = await query(
        "SELECT id, revoked_at, expires_at FROM user_sessions WHERE id = ? LIMIT 1",
        [payload.sid]
      );
      const sess = sessionRows[0];
      if (!sess || sess.revoked_at !== null || (sess.expires_at && new Date(sess.expires_at) <= now)) {
        return res.status(401).json({
          success: false,
          code: "SESSION_REVOKED",
          message: "Your session was signed out by Admin. Please sign in again.",
        });
      }

      // Throttled last_seen_at heartbeat update using JS UTC timestamp
      const twentySecondsAgo = new Date(now.getTime() - 20000);
      await query(
        "UPDATE user_sessions SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)",
        [now, payload.sid, twentySecondsAgo]
      ).catch(() => {});
    } catch {
      // Fall back gracefully only if user_sessions table is not yet initialized
    }
  }

  req.user = {
    id: payload.sub,
    userId: payload.userId,
    name: payload.name,
    role: payload.role,
    sid: payload.sid || null,
  };
  return next();
}

/**
 * Case-insensitive role guard (e.g., requireRole("Admin") or requireRole("Admin", "Manager")).
 */
function requireRole(...allowedRoles) {
  const allowedSet = new Set(allowedRoles.map((r) => r.toLowerCase()));
  return (req, res, next) => {
    const role = (req.user?.role || "").toLowerCase();
    if (!allowedSet.has(role)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to perform this action",
      });
    }
    return next();
  };
}

/**
 * Dynamic Roles & Permissions Matrix check backed by the `role_permissions` table.
 * Admin always bypasses; non-Admin roles require the requested column to be truthy.
 */
const PERMISSION_COL_MAP = {
  canView: "can_view",
  canCreate: "can_create",
  canEdit: "can_edit",
  canApprove: "can_approve",
};

function requirePermission(moduleName, action = "canView") {
  const column = PERMISSION_COL_MAP[action] || "can_view";
  const actionLabel = action.replace(/^can/, "").toLowerCase();

  return async (req, res, next) => {
    const role = (req.user?.role || "").trim();
    if (role.toLowerCase() === "admin") {
      return next();
    }

    try {
      const rows = await query(
        `SELECT ${column} AS allowed FROM role_permissions WHERE LOWER(role) = LOWER(?) AND module = ? LIMIT 1`,
        [role, moduleName]
      );
      if (rows.length > 0 && Boolean(rows[0].allowed)) {
        return next();
      }
      return res.status(403).json({
        success: false,
        message: `Permission denied: your role (${role || "Staff"}) cannot ${actionLabel} ${moduleName}.`,
      });
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = {
  requireAuth,
  requireRole,
  requirePermission,
};

