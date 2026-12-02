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
 * Verifies JWT signature and attaches req.user = { id, userId, name, role }.
 */
function requireAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }

  try {
    const payload = jwt.verify(token, env.jwt.secret);
    req.user = {
      id: payload.sub,
      userId: payload.userId,
      name: payload.name,
      role: payload.role,
    };
    return next();
  } catch {
    return res.status(401).json({ success: false, message: "Invalid or expired session token" });
  }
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

