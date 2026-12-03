const { query } = require("../config/db");

const CANONICAL_HALL_CHECK_ITEMS = [
  {
    id: "chk-1",
    label: "Chairs & tables count",
    helper: "Counted & unbroken (seating rows)",
  },
  {
    id: "chk-2",
    label: "Lights & electrical",
    helper: "All panels, switches & sockets",
  },
  {
    id: "chk-3",
    label: "Fans & air conditioning",
    helper: "Fans, AC units & remotes returned",
  },
  {
    id: "chk-4",
    label: "Sound system & stage",
    helper: "Mic, speakers, stage lights",
  },
  {
    id: "chk-5",
    label: "Washrooms",
    helper: "Taps, flush, cleanliness",
  },
  {
    id: "chk-6",
    label: "Kitchen & utensils",
    helper: "Gas, sinks, utensil count",
  },
  {
    id: "chk-7",
    label: "Floor, walls & doors",
    helper: "No stains, wall marks or damage",
  },
];

let schemaReadyPromise = null;

async function runSchemaMigrations() {
  // 1. Ensure inspection_photos table + checklist_item_id column
  await query(`
    CREATE TABLE IF NOT EXISTS inspection_photos (
      id VARCHAR(64) PRIMARY KEY,
      booking_receipt_no VARCHAR(32) NOT NULL,
      mode ENUM('Before Event', 'After Event') NOT NULL DEFAULT 'Before Event',
      checklist_item_id VARCHAR(64) NULL,
      label VARCHAR(200) NOT NULL,
      is_issue TINYINT(1) NOT NULL DEFAULT 0,
      data_url LONGTEXT NOT NULL,
      size_kb INT NOT NULL DEFAULT 0,
      uploaded_by VARCHAR(100) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_insp_photos_booking (booking_receipt_no)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const cols = await query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inspection_photos' AND COLUMN_NAME = 'checklist_item_id'`
  );
  if (cols.length === 0) {
    await query(
      "ALTER TABLE inspection_photos ADD COLUMN checklist_item_id VARCHAR(64) NULL AFTER mode"
    );
  }

  // 2. Ensure per-booking checklist table
  await query(`
    CREATE TABLE IF NOT EXISTS booking_hall_checks (
      booking_receipt_no VARCHAR(32) NOT NULL,
      item_id VARCHAR(64) NOT NULL,
      status ENUM('OK', 'Issue') NOT NULL DEFAULT 'OK',
      issue_cost INT NOT NULL DEFAULT 0,
      note TEXT NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (booking_receipt_no, item_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 3. Ensure all 7 canonical hall_check_items template rows exist with consistent labels
  for (const item of CANONICAL_HALL_CHECK_ITEMS) {
    await query(
      `INSERT INTO hall_check_items (id, label, helper, status, issue_cost, note)
       VALUES (?, ?, ?, 'OK', 0, '')
       ON DUPLICATE KEY UPDATE label = VALUES(label), helper = VALUES(helper), status = 'OK', issue_cost = 0, note = ''`,
      [item.id, item.label, item.helper]
    );
  }

  // 4. Deduplicate deposit_refunds per booking_receipt_no and enforce UNIQUE key
  const uniqueIdx = await query(
    `SELECT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'deposit_refunds'
       AND COLUMN_NAME = 'booking_receipt_no' AND NON_UNIQUE = 0`
  );

  if (uniqueIdx.length === 0) {
    const dupGroups = await query(
      `SELECT booking_receipt_no FROM deposit_refunds
       GROUP BY booking_receipt_no HAVING COUNT(*) > 1`
    );
    for (const grp of dupGroups) {
      const rows = await query(
        `SELECT id FROM deposit_refunds
         WHERE booking_receipt_no = ?
         ORDER BY
           CASE status WHEN 'Refunded' THEN 3 WHEN 'Sent for Approval' THEN 2 ELSE 1 END DESC,
           deduction_amount DESC,
           updated_at DESC`,
        [grp.booking_receipt_no]
      );
      const keepId = rows[0]?.id;
      for (let i = 1; i < rows.length; i++) {
        const dropId = rows[i].id;
        if (dropId && dropId !== keepId) {
          await query("DELETE FROM deposit_refunds WHERE id = ?", [dropId]);
        }
      }
    }
    await query(
      "ALTER TABLE deposit_refunds ADD UNIQUE INDEX uq_refunds_receipt (booking_receipt_no)"
    );
  }

  // 5. Ensure electricity rate & meter columns on system_settings and bookings
  const ensureColumn = async (table, colName, colDef) => {
    const existing = await query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [table, colName]
    );
    if (existing.length === 0) {
      await query(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`);
    }
  };

  await ensureColumn(
    "system_settings",
    "electricity_rate_per_unit",
    "DECIMAL(10,2) NOT NULL DEFAULT 15.00"
  );
  await ensureColumn(
    "bookings",
    "electricity_rate_per_unit",
    "DECIMAL(10,2) NOT NULL DEFAULT 15.00"
  );
  await query("UPDATE system_settings SET electricity_rate_per_unit = 15.00 WHERE electricity_rate_per_unit = 12.00").catch(() => {});
  await ensureColumn("bookings", "electricity_waived", "TINYINT(1) NOT NULL DEFAULT 0");
  await ensureColumn("bookings", "meter_opening_unit", "DECIMAL(12,2) NULL");
  await ensureColumn("bookings", "meter_opening_at", "DATETIME NULL");
  await ensureColumn("bookings", "meter_opening_by", "VARCHAR(100) NULL");
  await ensureColumn("bookings", "meter_closing_unit", "DECIMAL(12,2) NULL");
  await ensureColumn("bookings", "meter_closing_at", "DATETIME NULL");
  await ensureColumn("bookings", "meter_closing_by", "VARCHAR(100) NULL");

  // 6. Ensure admin communication notes on approvals & maintenance_tickets
  await ensureColumn("approvals", "admin_note", "TEXT NULL");
  await ensureColumn("maintenance_tickets", "admin_note", "TEXT NULL");
  await ensureColumn("maintenance_tickets", "completion_note", "TEXT NULL");

  // 7. Ensure Web Push VAPID keys & subscriptions tables
  await query(`
    CREATE TABLE IF NOT EXISTS push_vapid_keys (
      id TINYINT UNSIGNED PRIMARY KEY DEFAULT 1,
      public_key TEXT NOT NULL,
      private_key TEXT NOT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id VARCHAR(64) PRIMARY KEY,
      endpoint_hash CHAR(64) NOT NULL UNIQUE,
      user_id VARCHAR(64) NOT NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'Manager',
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 6. Ensure notifications table has actor_user_id column and flexible audience VARCHAR(32)
  const notifActorCols = await query(`
    SELECT COLUMN_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND COLUMN_NAME = 'actor_user_id'
  `);
  if (notifActorCols.length === 0) {
    await query("ALTER TABLE notifications ADD COLUMN actor_user_id VARCHAR(64) NULL AFTER href");
  }
  await query("ALTER TABLE notifications MODIFY COLUMN audience VARCHAR(32) NOT NULL DEFAULT 'admin'");

  // 7. Widen bookings event_title / event_type columns so manual occasion details under Others fit cleanly
  await query("ALTER TABLE bookings MODIFY COLUMN event_title VARCHAR(255) NOT NULL");
  await query("ALTER TABLE bookings MODIFY COLUMN event_type VARCHAR(160) NOT NULL");

  // 8. Ensure all 19 modules x 4 roles exist in role_permissions (preserving any admin-customized toggles)
  const allModules = [
    "Dashboard",
    "Search",
    "Notifications",
    "Bookings",
    "Calendar",
    "Customers",
    "Payments",
    "Expenses",
    "Deposit Refunds",
    "Invoices & Receipts",
    "Maintenance",
    "Inspections",
    "Attendance",
    "Analytics",
    "Reports",
    "Approvals",
    "Users",
    "Settings",
    "Audit Logs",
  ];
  const roleDefaults = {
    Admin: (mod) => [1, mod !== "Audit Logs" ? 1 : 0, mod !== "Audit Logs" ? 1 : 0, 1],
    Manager: (mod) => {
      const view = [
        "Dashboard",
        "Search",
        "Notifications",
        "Bookings",
        "Calendar",
        "Customers",
        "Payments",
        "Expenses",
        "Deposit Refunds",
        "Invoices & Receipts",
        "Maintenance",
        "Inspections",
        "Attendance",
        "Analytics",
        "Reports",
      ].includes(mod)
        ? 1
        : 0;
      const create = [
        "Bookings",
        "Calendar",
        "Customers",
        "Payments",
        "Expenses",
        "Deposit Refunds",
        "Invoices & Receipts",
        "Maintenance",
        "Inspections",
        "Attendance",
      ].includes(mod)
        ? 1
        : 0;
      const edit = [
        "Bookings",
        "Calendar",
        "Customers",
        "Deposit Refunds",
        "Maintenance",
        "Inspections",
      ].includes(mod)
        ? 1
        : 0;
      return [view, create, edit, 0];
    },
    Accountant: (mod) => {
      const view = [
        "Dashboard",
        "Search",
        "Notifications",
        "Bookings",
        "Customers",
        "Payments",
        "Expenses",
        "Deposit Refunds",
        "Invoices & Receipts",
        "Analytics",
        "Reports",
      ].includes(mod)
        ? 1
        : 0;
      const create = ["Payments", "Expenses", "Deposit Refunds", "Invoices & Receipts"].includes(mod)
        ? 1
        : 0;
      const edit = mod === "Deposit Refunds" ? 1 : 0;
      return [view, create, edit, 0];
    },
    Staff: (mod) => {
      const view = [
        "Dashboard",
        "Search",
        "Notifications",
        "Bookings",
        "Calendar",
        "Maintenance",
        "Inspections",
        "Attendance",
      ].includes(mod)
        ? 1
        : 0;
      const create = ["Maintenance", "Inspections", "Attendance"].includes(mod) ? 1 : 0;
      const edit = ["Maintenance", "Inspections"].includes(mod) ? 1 : 0;
      return [view, create, edit, 0];
    },
  };
  const roleShort = { Admin: "admin", Manager: "mgr", Accountant: "acc", Staff: "stf" };

  for (const [roleName, getFlags] of Object.entries(roleDefaults)) {
    for (const mod of allModules) {
      const id = `rp-${roleShort[roleName]}-${mod.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
      const [v, c, e, a] = getFlags(mod);
      await query(
        `INSERT INTO role_permissions (id, role, module, can_view, can_create, can_edit, can_approve)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = id`,
        [id, roleName, mod, v, c, e, a]
      );
    }
  }

  // 9. Ensure active website sessions table for IG-style Admin session viewer & remote sign-out
  await query(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      id VARCHAR(64) PRIMARY KEY,
      user_db_id VARCHAR(64) NOT NULL,
      user_id VARCHAR(64) NOT NULL,
      name VARCHAR(120) NOT NULL,
      role VARCHAR(32) NOT NULL,
      device_id VARCHAR(80) NULL,
      device_label VARCHAR(160) NULL,
      ip_address VARCHAR(64) NULL,
      user_agent VARCHAR(255) NULL,
      latitude DECIMAL(10, 7) NULL,
      longitude DECIMAL(10, 7) NULL,
      last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME NULL,
      revoked_at DATETIME NULL,
      revoked_by VARCHAR(64) NULL,
      INDEX idx_sessions_user (user_db_id),
      INDEX idx_sessions_active (revoked_at, last_seen_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 10. Ensure physical Booking Slip attachment columns & storage table
  await ensureColumn("bookings", "has_booking_slip", "TINYINT(1) NOT NULL DEFAULT 0");
  await ensureColumn("bookings", "booking_slip_name", "VARCHAR(200) NULL");
  await ensureColumn("bookings", "booking_slip_size_kb", "INT NULL");

  await query(`
    CREATE TABLE IF NOT EXISTS booking_slips (
      booking_id VARCHAR(64) PRIMARY KEY,
      receipt_no VARCHAR(32) NOT NULL,
      file_name VARCHAR(200) NOT NULL,
      size_kb INT NOT NULL DEFAULT 0,
      data_url LONGTEXT NOT NULL,
      uploaded_by VARCHAR(100) NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_booking_slips_receipt (receipt_no)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

function ensureModule5AndFinanceSchema() {
  if (!schemaReadyPromise) {
    schemaReadyPromise = runSchemaMigrations().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

module.exports = {
  CANONICAL_HALL_CHECK_ITEMS,
  ensureModule5AndFinanceSchema,
};
