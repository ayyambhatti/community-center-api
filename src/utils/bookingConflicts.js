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

/**
 * Finds an approved/active booking conflict (ignoring Cancelled and Awaiting approval).
 */
async function findHallBookingConflict(conn, { hall, dateISO, endDateISO, excludeBookingId }) {
  const params = [];
  let sql =
    "SELECT id, receipt_no, hall, date_iso, end_date_iso, status FROM bookings WHERE status NOT IN ('Cancelled', 'Awaiting approval')";
  if (excludeBookingId) {
    sql += " AND id <> ?";
    params.push(excludeBookingId);
  }
  const [existing] = await conn.execute(sql, params);
  return (
    existing.find(
      (b) =>
        datesOverlap(dateISO, endDateISO, b.date_iso, b.end_date_iso) &&
        hallsConflict(hall, b.hall)
    ) || null
  );
}

module.exports = {
  hallsConflict,
  datesOverlap,
  findHallBookingConflict,
};
