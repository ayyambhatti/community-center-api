const express = require("express");
const { query, withTransaction } = require("../config/db");
const { requireAuth, requirePermission } = require("../middleware/auth");
const { asyncHandler } = require("../middleware/errorHandler");
const { generateId, getSystemSettings, recordActivity } = require("../utils/audit");
const { mapApplicant, mapBooking } = require("../utils/formatters");
const { ensureModule5AndFinanceSchema } = require("../utils/schemaEnsure");

const router = express.Router();
router.use(["/bookings", "/applicants"], requireAuth);

function hallsConflict(hallA, hallB) {
  const a = (hallA || "").toLowerCase();
  const b = (hallB || "").toLowerCase();
  if (a === b) return true;
  return (
    (a.includes("ground") && b.includes("ground")) ||
    (a.includes("first floor") && b.includes("first floor"))
  );
}

function datesOverlap(startA, endA, startB, endB) {
  const finalEndA = endA || startA;
  const finalEndB = endB || startB;
  return startA <= finalEndB && startB <= finalEndA;
}

router.get(
  "/bookings",
  asyncHandler(async (req, res) => {
    const rows = await query("SELECT * FROM bookings ORDER BY date_iso ASC, created_at DESC");
    res.json({ success: true, bookings: rows.map(mapBooking) });
  })
);

router.get(
  "/bookings/:id",
  asyncHandler(async (req, res) => {
    await ensureModule5AndFinanceSchema();
    const { id } = req.params;
    const rows = await query(
      "SELECT * FROM bookings WHERE id = ? OR receipt_no = ? LIMIT 1",
      [id, id]
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    res.json({ success: true, booking: mapBooking(rows[0]) });
  })
);

router.get(
  "/bookings/:id/slip",
  asyncHandler(async (req, res) => {
    await ensureModule5AndFinanceSchema();
    const { id } = req.params;
    const rows = await query(
      `SELECT booking_id, receipt_no, file_name, size_kb, data_url, uploaded_by, updated_at
       FROM booking_slips
       WHERE booking_id = ? OR receipt_no = ?
       LIMIT 1`,
      [id, id]
    );
    if (!rows.length) {
      return res.json({ success: true, slip: null });
    }
    const row = rows[0];
    res.json({
      success: true,
      slip: {
        bookingId: row.booking_id,
        receiptNo: row.receipt_no,
        name: row.file_name,
        sizeKb: Number(row.size_kb || 0),
        dataUrl: row.data_url,
        uploadedBy: row.uploaded_by || undefined,
        updatedAt: row.updated_at || undefined,
      },
    });
  })
);

router.post(
  "/bookings",
  requirePermission("Bookings", "canCreate"),
  asyncHandler(async (req, res) => {
    await ensureModule5AndFinanceSchema();
    const body = req.body || {};
    const {
      eventTitle,
      eventType = "Wedding",
      applicantId,
      applicantName,
      phone = "",
      hall = "Ground Floor",
      isAC = false,
      dateISO,
      endDateISO,
      dateLabel,
      timing,
      guests = 0,
      rent = 0,
      deposit = 0,
      paid = 0,
      isFreeUse = false,
      notes = "",
      paymentMode = "Cash",
    } = body;

    if (!eventTitle || !applicantName || !dateISO || !timing) {
      return res.status(400).json({
        success: false,
        message: "Event title, applicant name, date, and timing are required.",
      });
    }

    const slipDataUrl = typeof body.slipPhoto?.dataUrl === "string" ? body.slipPhoto.dataUrl.trim() : "";
    const slipFileName = String(body.slipPhoto?.name || "booking-slip.jpg").trim().slice(0, 200);
    const slipSizeKb = Math.max(0, Math.round(Number(body.slipPhoto?.sizeKb || 0)));
    if (!slipDataUrl || !slipDataUrl.startsWith("data:image/")) {
      return res.status(400).json({
        success: false,
        message: "Photo of the physical Booking Slip form is required.",
      });
    }
    if (slipDataUrl.length > 4_000_000) {
      return res.status(400).json({
        success: false,
        message: "Booking Slip photo is too large. Please upload a smaller image.",
      });
    }

    const todayISO = new Date().toISOString().slice(0, 10);
    if (dateISO < todayISO) {
      return res.status(400).json({
        success: false,
        message: "Bookings cannot be scheduled for past dates. Please select today or a future date.",
      });
    }

    const totalCharges = Number(rent) + Number(deposit);
    if (Number(paid) < 0 || (!isFreeUse && Number(paid) > totalCharges)) {
      return res.status(400).json({
        success: false,
        message: "Advance paid cannot exceed total hall charges + security deposit.",
      });
    }

    const isAdminActor = (req.user?.role || "").toLowerCase() === "admin";

    const created = await withTransaction(async (conn) => {
      const settings = await getSystemSettings(conn);
      const [existing] = await conn.execute(
        "SELECT id, receipt_no, hall, date_iso, end_date_iso, status FROM bookings WHERE status <> 'Cancelled'"
      );

      const conflict = existing.find(
        (b) =>
          datesOverlap(dateISO, endDateISO, b.date_iso, b.end_date_iso) &&
          hallsConflict(hall, b.hall)
      );
      if (conflict) {
        const err = new Error(
          `Hall "${hall}" is already booked for this date (Receipt #${conflict.receipt_no}).`
        );
        err.statusCode = 409;
        throw err;
      }

      const [maxRows] = await conn.execute(
        "SELECT MAX(CAST(receipt_no AS UNSIGNED)) AS max_no FROM bookings"
      );
      const nextNum = Math.max(1055, Number(maxRows[0]?.max_no || 0)) + 1;
      const nextReceiptNo = body.receiptNo || String(nextNum);
      const bookingId = generateId("bk");

      let resolvedApplicantId = null;
      if (applicantId) {
        const [appRows] = await conn.execute("SELECT id FROM applicants WHERE id = ? LIMIT 1", [
          applicantId,
        ]);
        if (appRows[0]?.id) {
          resolvedApplicantId = appRows[0].id;
        }
      }

      // Every non-Admin new booking (or Free Use booking) goes to Admin approval when enabled
      const needsApproval =
        !isAdminActor &&
        (Boolean(settings.require_booking_admin_approval ?? 1) ||
          Boolean(isFreeUse && settings.require_free_use_admin_approval));

      const initialStatus = needsApproval
        ? "Awaiting approval"
        : isAdminActor
        ? body.status || "Confirmed"
        : "Pending";
      const depositStatus = isFreeUse || Number(deposit) <= 0 ? "N/A" : "Held";
      const electricityRatePerUnit = Math.max(
        0,
        Number(body.electricityRatePerUnit ?? settings.electricity_rate_per_unit ?? 15)
      );
      const electricityWaived =
        body.electricityWaived !== undefined ? (body.electricityWaived ? 1 : 0) : isFreeUse ? 1 : 0;

      await conn.execute(
        `INSERT INTO bookings (
          id, receipt_no, event_title, event_type, applicant_id, applicant_name, phone,
          hall, is_ac, date_iso, end_date_iso, date_label, timing, guests,
          rent, deposit, paid, status, is_free_use, notes, payment_mode,
          created_at_label, created_by, deposit_status,
          electricity_rate_per_unit, electricity_waived,
          has_booking_slip, booking_slip_name, booking_slip_size_kb
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          bookingId,
          nextReceiptNo,
          String(eventTitle).trim().slice(0, 255),
          String(eventType || "Wedding").trim().slice(0, 160),
          resolvedApplicantId,
          applicantName,
          phone,
          hall,
          isAC ? 1 : 0,
          dateISO,
          endDateISO || null,
          dateLabel || dateISO,
          timing,
          Number(guests || 0),
          Number(rent || 0),
          Number(deposit || 0),
          Number(paid || 0),
          initialStatus,
          isFreeUse ? 1 : 0,
          notes || null,
          paymentMode || null,
          body.createdAtLabel || "Just now",
          req.user.name || req.user.userId,
          depositStatus,
          electricityRatePerUnit,
          electricityWaived,
          slipFileName,
          slipSizeKb,
        ]
      );

      await conn.execute(
        `INSERT INTO booking_slips (booking_id, receipt_no, file_name, size_kb, data_url, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [bookingId, nextReceiptNo, slipFileName, slipSizeKb, slipDataUrl, req.user.name || req.user.userId]
      );

      if (Number(paid) > 0) {
        const payReceipt = `REC-${new Date().getFullYear()}-${nextReceiptNo}`;
        await conn.execute(
          `INSERT INTO payments (
            id, receipt_no, booking_id, booking_receipt_no, applicant_name,
            event_title, type, amount, mode, reference, date_label
          ) VALUES (?, ?, ?, ?, ?, ?, 'Advance', ?, ?, ?, ?)`,
          [
            generateId("pay"),
            payReceipt,
            bookingId,
            nextReceiptNo,
            applicantName,
            eventTitle,
            Number(paid),
            paymentMode || "Cash",
            "Booking Advance",
            dateLabel || dateISO,
          ]
        );
      }

      if (needsApproval) {
        await conn.execute(
          `INSERT INTO approvals (id, type, title, detail, amount_label, requester, reference_no, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')`,
          [
            generateId("apr"),
            isFreeUse ? "Free Hall Use" : "Booking",
            `${isFreeUse ? "Free Hall Request" : "New Booking"} — ${eventTitle}`,
            `${applicantName} (${hall}) on ${dateLabel || dateISO} · ${timing}`,
            isFreeUse ? "₹0 (Free Use)" : `₹${totalCharges.toLocaleString("en-IN")}`,
            req.user.name || req.user.userId,
            nextReceiptNo,
          ]
        );
      }

      await recordActivity(conn, {
        userLabel: req.user.name || req.user.role,
        module: "Booking",
        action: `Created booking #${nextReceiptNo}`,
        detail: `${eventTitle} · ${applicantName} · ${hall} on ${dateLabel || dateISO}${needsApproval ? " (Awaiting Admin approval)" : ""}`,
        category: needsApproval ? "Approvals" : "Bookings",
        alertTitle: needsApproval
          ? `Booking Approval Needed — #${nextReceiptNo}`
          : `New Booking #${nextReceiptNo} — ${eventTitle}`,
        alertDetail: `${applicantName} · ${hall} (${dateLabel || dateISO})`,
        href: needsApproval ? "/approvals" : "/bookings",
        actorUserId: req.user.userId,
        actorRole: req.user.role,
      });

      const [rows] = await conn.execute("SELECT * FROM bookings WHERE id = ? LIMIT 1", [bookingId]);
      return mapBooking(rows[0]);
    });

    res.status(201).json({ success: true, booking: created });
  })
);

router.patch(
  "/bookings/:id",
  requirePermission("Bookings", "canEdit"),
  asyncHandler(async (req, res) => {
    await ensureModule5AndFinanceSchema();
    const { id } = req.params;
    const patch = req.body || {};
    const isAdminActor = (req.user?.role || "").toLowerCase() === "admin";

    const updated = await withTransaction(async (conn) => {
      const [rows] = await conn.execute(
        "SELECT * FROM bookings WHERE id = ? OR receipt_no = ? LIMIT 1",
        [id, id]
      );
      const current = rows[0];
      if (!current) {
        const err = new Error("Booking not found");
        err.statusCode = 404;
        throw err;
      }

      if (patch.status === "Confirmed" && current.status !== "Confirmed" && !isAdminActor) {
        const err = new Error("Only Admin can approve or confirm bookings.");
        err.statusCode = 403;
        throw err;
      }

      // Non-Admin cancellation requests go to Admin approval before cancelling
      if (patch.status === "Cancelled" && current.status !== "Awaiting approval" && !isAdminActor) {
        await conn.execute(
          `INSERT INTO approvals (id, type, title, detail, amount_label, requester, reference_no, status)
           VALUES (?, 'Booking Cancellation', ?, ?, ?, ?, ?, 'Pending')`,
          [
            generateId("apr"),
            `Cancel Booking #${current.receipt_no} — ${current.event_title}`,
            `${current.applicant_name}${patch.cancellationReason ? ` · Reason: ${patch.cancellationReason}` : ""}`,
            `₹${Number(current.rent || 0).toLocaleString("en-IN")}`,
            req.user.name || req.user.userId,
            current.receipt_no,
          ]
        );

        await recordActivity(conn, {
          userLabel: req.user.name || req.user.role,
          module: "Booking",
          action: `Requested cancellation for #${current.receipt_no}`,
          detail: patch.cancellationReason || "Awaiting Admin approval",
          category: "Approvals",
          alertTitle: `Cancellation Approval Needed — #${current.receipt_no}`,
          alertDetail: `${current.event_title} · ${current.applicant_name}`,
          href: "/approvals",
          actorUserId: req.user.userId,
          actorRole: req.user.role,
          forceAudience: "admin",
        });

        return { booking: mapBooking(current), pendingApproval: true };
      }

      const nextHall = patch.hall ?? current.hall;
      const nextDateISO = patch.dateISO ?? current.date_iso;
      const nextEndDateISO = patch.endDateISO !== undefined ? patch.endDateISO : current.end_date_iso;
      const nextStatus = patch.status ?? current.status;

      if (nextStatus !== "Cancelled") {
        const [existing] = await conn.execute(
          "SELECT id, receipt_no, hall, date_iso, end_date_iso FROM bookings WHERE id <> ? AND status <> 'Cancelled'",
          [current.id]
        );
        const conflict = existing.find(
          (b) =>
            datesOverlap(nextDateISO, nextEndDateISO, b.date_iso, b.end_date_iso) &&
            hallsConflict(nextHall, b.hall)
        );
        if (conflict) {
          const err = new Error(
            `Hall "${nextHall}" is already booked for this date (Receipt #${conflict.receipt_no}).`
          );
          err.statusCode = 409;
          throw err;
        }
      }

      const nextIsFreeUse = patch.isFreeUse !== undefined ? (patch.isFreeUse ? 1 : 0) : current.is_free_use;
      const nextReason = patch.cancellationReason ?? current.cancellation_reason;
      const nextNotes = patch.notes ?? current.notes;
      const nextTiming = patch.timing ?? current.timing;

      const patchSlipUrl =
        typeof patch.slipPhoto?.dataUrl === "string" ? patch.slipPhoto.dataUrl.trim() : "";
      const hasNewSlip = patchSlipUrl.startsWith("data:image/");
      const isFormEdit =
        patch.eventTitle !== undefined ||
        patch.hall !== undefined ||
        patch.dateISO !== undefined ||
        patch.slipPhoto !== undefined;
      if (isFormEdit && nextStatus !== "Cancelled" && !current.has_booking_slip && !hasNewSlip) {
        const err = new Error("Photo of the physical Booking Slip form is mandatory.");
        err.statusCode = 400;
        throw err;
      }
      if (hasNewSlip && patchSlipUrl.length > 4_000_000) {
        const err = new Error("Booking Slip photo is too large. Please upload a smaller image.");
        err.statusCode = 400;
        throw err;
      }
      const nextSlipName = hasNewSlip
        ? String(patch.slipPhoto?.name || "booking-slip.jpg").trim().slice(0, 200)
        : current.booking_slip_name;
      const nextSlipSize = hasNewSlip
        ? Math.max(0, Math.round(Number(patch.slipPhoto?.sizeKb || 0)))
        : current.booking_slip_size_kb;

      await conn.execute(
        `UPDATE bookings
         SET event_title = ?, event_type = ?, applicant_name = ?, phone = ?,
             hall = ?, is_ac = ?, date_iso = ?, end_date_iso = ?, date_label = ?,
             timing = ?, guests = ?, rent = ?, deposit = ?, paid = ?,
             is_free_use = ?, payment_mode = ?, status = ?, cancellation_reason = ?, notes = ?,
             has_booking_slip = ?, booking_slip_name = ?, booking_slip_size_kb = ?
         WHERE id = ?`,
        [
          patch.eventTitle !== undefined ? String(patch.eventTitle).trim().slice(0, 255) : current.event_title,
          patch.eventType !== undefined ? String(patch.eventType).trim().slice(0, 160) : current.event_type,
          patch.applicantName ?? current.applicant_name,
          patch.phone ?? current.phone,
          nextHall,
          patch.isAC !== undefined ? (patch.isAC ? 1 : 0) : current.is_ac,
          nextDateISO,
          nextEndDateISO || null,
          patch.dateLabel ?? current.date_label,
          nextTiming,
          patch.guests !== undefined ? Number(patch.guests) : current.guests,
          patch.rent !== undefined ? Number(patch.rent) : current.rent,
          patch.deposit !== undefined ? Number(patch.deposit) : current.deposit,
          patch.paid !== undefined ? Number(patch.paid) : current.paid,
          nextIsFreeUse,
          patch.paymentMode ?? current.payment_mode,
          nextStatus,
          nextReason || null,
          nextNotes || null,
          hasNewSlip ? 1 : current.has_booking_slip,
          nextSlipName || null,
          nextSlipSize ?? null,
          current.id,
        ]
      );

      if (hasNewSlip) {
        await conn.execute(
          `INSERT INTO booking_slips (booking_id, receipt_no, file_name, size_kb, data_url, uploaded_by)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             file_name = VALUES(file_name),
             size_kb = VALUES(size_kb),
             data_url = VALUES(data_url),
             uploaded_by = VALUES(uploaded_by)`,
          [
            current.id,
            current.receipt_no,
            nextSlipName,
            nextSlipSize || 0,
            patchSlipUrl,
            req.user.name || req.user.userId,
          ]
        );
      }

      if (isAdminActor && nextStatus === "Confirmed") {
        await conn.execute(
          `UPDATE approvals
           SET status = 'Approved', decided_by = ?, decided_at = NOW()
           WHERE reference_no = ? AND type IN ('Booking', 'Free Hall Use') AND status = 'Pending'`,
          [req.user.name || req.user.userId, current.receipt_no]
        );
      } else if (isAdminActor && nextStatus === "Cancelled") {
        await conn.execute(
          `UPDATE approvals
           SET status = CASE WHEN type = 'Booking Cancellation' THEN 'Approved' ELSE 'Rejected' END,
               decided_by = ?, decided_at = NOW()
           WHERE reference_no = ? AND type IN ('Booking', 'Free Hall Use', 'Booking Cancellation') AND status = 'Pending'`,
          [req.user.name || req.user.userId, current.receipt_no]
        );
      }

      await recordActivity(conn, {
        userLabel: req.user.name || req.user.role,
        module: "Booking",
        action: `Updated booking #${current.receipt_no}`,
        detail: `Status: ${nextStatus}${nextReason ? ` (${nextReason})` : ""}`,
        category: "Bookings",
        alertTitle: `Booking #${current.receipt_no} Updated (${nextStatus})`,
        alertDetail: `${patch.eventTitle ?? current.event_title} · ${patch.applicantName ?? current.applicant_name}`,
        href: `/bookings/${current.receipt_no}`,
        actorUserId: req.user.userId,
        actorRole: req.user.role,
      });

      const [after] = await conn.execute("SELECT * FROM bookings WHERE id = ? LIMIT 1", [current.id]);
      return { booking: mapBooking(after[0]), pendingApproval: false };
    });

    res.status(updated.pendingApproval ? 202 : 200).json({
      success: true,
      pendingApproval: updated.pendingApproval,
      booking: updated.booking,
    });
  })
);

router.get(
  "/applicants",
  asyncHandler(async (req, res) => {
    const rows = await query("SELECT * FROM applicants ORDER BY name ASC");
    res.json({ success: true, applicants: rows.map(mapApplicant) });
  })
);

router.post(
  "/applicants",
  requirePermission("Customers", "canCreate"),
  asyncHandler(async (req, res) => {
    const { name, phone = "", address = "", idProofMasked = "", notes = "", preferences = [] } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: "Customer name is required." });
    }

    const id = generateId("app");
    const code = `CUST-${Math.floor(1000 + Math.random() * 9000)}`;
    await query(
      `INSERT INTO applicants (id, customer_code, name, phone, address, id_proof_masked, notes, member_since, preferences_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        code,
        name.trim(),
        phone.trim(),
        address,
        idProofMasked,
        notes,
        new Date().toLocaleDateString("en-IN", { month: "short", year: "numeric" }),
        JSON.stringify(Array.isArray(preferences) ? preferences : []),
      ]
    );

    const rows = await query("SELECT * FROM applicants WHERE id = ? LIMIT 1", [id]);
    res.status(201).json({ success: true, applicant: mapApplicant(rows[0]) });
  })
);

router.patch(
  "/applicants/:id",
  requirePermission("Customers", "canEdit"),
  asyncHandler(async (req, res) => {
    await ensureModule5AndFinanceSchema();
    const { id } = req.params;
    const body = req.body || {};
    const isAdminActor = (req.user?.role || "").toLowerCase() === "admin";

    const result = await withTransaction(async (conn) => {
      const settings = await getSystemSettings(conn);
      const [rows] = await conn.execute("SELECT * FROM applicants WHERE id = ? LIMIT 1", [id]);
      const existing = rows[0];
      if (!existing) {
        const err = new Error("Customer not found");
        err.statusCode = 404;
        throw err;
      }

      const needsApproval = !isAdminActor && Boolean(settings.require_customer_edit_admin_approval ?? 1);
      if (needsApproval) {
        const updates = {
          name: body.name ?? existing.name,
          phone: body.phone ?? existing.phone,
          address: body.address ?? existing.address,
          idProofMasked: body.idProofMasked ?? existing.id_proof_masked,
          notes: body.notes ?? existing.notes,
          preferences: body.preferences ?? undefined,
        };

        await conn.execute(
          `INSERT INTO approvals (id, type, title, detail, amount_label, requester, reference_no, status, metadata_json)
           VALUES (?, 'Customer Edit', ?, ?, 'Profile Edit', ?, ?, 'Pending', ?)`,
          [
            generateId("apr"),
            `Edit Customer — ${existing.name}`,
            `Proposed changes for ${existing.customer_code || existing.id} (${updates.phone})`,
            req.user.name || req.user.userId,
            existing.customer_code || existing.id,
            JSON.stringify({ applicantId: id, updates }),
          ]
        );

        await recordActivity(conn, {
          userLabel: req.user.name || req.user.role,
          module: "Booking",
          action: `Requested customer edit (${existing.name})`,
          detail: `Changes sent for Admin approval (${updates.phone})`,
          category: "Approvals",
          alertTitle: `Customer Edit Approval Needed — ${existing.name}`,
          alertDetail: `Requested by ${req.user.name || req.user.role}`,
          href: "/approvals",
          actorUserId: req.user.userId,
          actorRole: req.user.role,
          forceAudience: "admin",
        });

        return { applicant: mapApplicant(existing), pendingApproval: true };
      }

      await conn.execute(
        `UPDATE applicants
         SET name = ?, phone = ?, address = ?, id_proof_masked = ?, notes = ?, preferences_json = ?
         WHERE id = ?`,
        [
          body.name ?? existing.name,
          body.phone ?? existing.phone,
          body.address ?? existing.address,
          body.idProofMasked ?? existing.id_proof_masked,
          body.notes ?? existing.notes,
          body.preferences ? JSON.stringify(body.preferences) : existing.preferences_json,
          id,
        ]
      );

      const [updated] = await conn.execute("SELECT * FROM applicants WHERE id = ? LIMIT 1", [id]);
      return { applicant: mapApplicant(updated[0]), pendingApproval: false };
    });

    res.status(result.pendingApproval ? 202 : 200).json({
      success: true,
      pendingApproval: result.pendingApproval,
      applicant: result.applicant,
    });
  })
);

module.exports = router;
