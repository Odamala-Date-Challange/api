import { Router, type Request, type Response } from "express";
import { BookingRow, ensureBookingsTable, ensurePeopleTables, getSql, isDatabaseConfigured } from "./db.js";
import { sendSavedWhatsappTemplate } from "./whatsapp.js";
import { authenticateOwner } from "./owners.js";

const router = Router();
const paymentStatuses = new Set(["paid", "partially_paid", "pay_later"]);
const deliveryStatuses = new Set(["pending", "delivered"]);
type CashbackSummary = { studentId: number; earnedAmount: number; paidAmount: number };

async function cashbackSummary(studentId?: number): Promise<CashbackSummary[]> {
  const sql = getSql();
  if (studentId) {
    return await sql`
      SELECT s.id AS "studentId",
        COALESCE(SUM(10) FILTER (WHERE t.id IS NOT NULL AND b.cashback_claimed = TRUE), 0)::int AS "earnedAmount",
        COALESCE(p.paid_amount, 0)::float8 AS "paidAmount"
      FROM challenge_students s
      LEFT JOIN challenge_bookings b ON b.student_id = s.id
      LEFT JOIN challenge_types t ON t.id = b.challenge_type_id AND LOWER(t.name) LIKE 'mahall%'
      LEFT JOIN challenge_cashback_payouts p ON p.student_id = s.id
      WHERE s.id = ${studentId}
      GROUP BY s.id, p.paid_amount
    ` as CashbackSummary[];
  }
  return await sql`
    SELECT s.id AS "studentId",
      COALESCE(SUM(10) FILTER (WHERE t.id IS NOT NULL AND b.cashback_claimed = TRUE), 0)::int AS "earnedAmount",
      COALESCE(p.paid_amount, 0)::float8 AS "paidAmount"
    FROM challenge_students s
    LEFT JOIN challenge_bookings b ON b.student_id = s.id
    LEFT JOIN challenge_types t ON t.id = b.challenge_type_id AND LOWER(t.name) LIKE 'mahall%'
    LEFT JOIN challenge_cashback_payouts p ON p.student_id = s.id
    GROUP BY s.id, p.paid_amount
  ` as CashbackSummary[];
}

router.get("/cashback", authenticateOwner, async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensureBookingsTable();
    await ensurePeopleTables();
    res.json({ accounts: await cashbackSummary() });
  } catch (error) { databaseError(res, error, "Could not load cashback accounts."); }
});

router.get("/cashback/:studentId", async (req: Request, res: Response) => {
  const studentId = positiveInteger(req.params.studentId);
  if (!studentId) return void res.status(400).json({ error: "A valid student id is required." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensureBookingsTable();
    await ensurePeopleTables();
    const [account] = await cashbackSummary(studentId);
    if (!account) return void res.status(404).json({ error: "Cashback account not found." });
    res.json({ account });
  } catch (error) { databaseError(res, error, "Could not load cashback account."); }
});

router.put("/cashback/:studentId", authenticateOwner, async (req: Request, res: Response) => {
  const studentId = positiveInteger(req.params.studentId);
  const paidAmount = Number(req.body?.paidAmount);
  if (!studentId || !Number.isFinite(paidAmount) || paidAmount < 0 || Math.abs(paidAmount * 100 - Math.round(paidAmount * 100)) > 1e-7) {
    return void res.status(400).json({ error: "Enter a valid cashback amount paid." });
  }
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensureBookingsTable();
    await ensurePeopleTables();
    const [account] = await cashbackSummary(studentId);
    if (!account) return void res.status(404).json({ error: "Cashback account not found." });
    if (paidAmount > Number(account.earnedAmount)) return void res.status(400).json({ error: "Cashback paid cannot exceed the amount earned." });
    const [updated] = await getSql()`
      INSERT INTO challenge_cashback_payouts (student_id, paid_amount, updated_at)
      VALUES (${studentId}, ${paidAmount}, NOW())
      ON CONFLICT (student_id) DO UPDATE SET paid_amount = EXCLUDED.paid_amount, updated_at = NOW()
      RETURNING paid_amount::float8 AS "paidAmount"
    ` as Array<{ paidAmount: number }>;
    res.json({ account: { ...account, paidAmount: Number(updated.paidAmount) } });
  } catch (error) { databaseError(res, error, "Could not update cashback payout."); }
});

function positiveInteger(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function normalizePhone(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  return digits ? digits : null;
}

function toBooking(row: BookingRow) {
  return {
    id: Number(row.id),
    studentId: Number(row.student_id),
    challengeTypeId: Number(row.challenge_type_id),
    packCount: Number(row.pack_count),
    name: row.name,
    houseName: row.house_name,
    address: row.address,
    mahall: row.mahall,
    phoneNo: row.phone_no ?? "",
    whatsappNo: row.whatsapp_no ?? "",
    paymentAmount: row.payment_amount === null ? undefined : Number(row.payment_amount),
    paymentStatus: row.payment_status ?? undefined,
    deliveryStatus: row.delivery_status,
    cashbackClaimed: Boolean(row.cashback_claimed),
    createdAt: row.created_at,
  };
}

function readBookingInput(body: unknown, requireDeliveryStatus: boolean) {
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const studentId = positiveInteger(data.studentId);
  const challengeTypeId = positiveInteger(data.challengeTypeId);
  const packCount = positiveInteger(data.packCount);
  const name = typeof data.name === "string" ? data.name.trim() : "";
  const houseName = typeof data.houseName === "string" ? data.houseName.trim() : "";
  const address = typeof data.address === "string" ? data.address.trim() : "";
  const mahall = typeof data.mahall === "string" ? data.mahall.trim() : "";
  const phoneNo = typeof data.phoneNo === "string" ? data.phoneNo.trim() : "";
  const whatsappNo = typeof data.whatsappNo === "string" ? data.whatsappNo.trim() : "";
  const paymentStatus = data.paymentStatus === null || data.paymentStatus === undefined || data.paymentStatus === ""
    ? null
    : typeof data.paymentStatus === "string" && paymentStatuses.has(data.paymentStatus)
      ? data.paymentStatus as "paid" | "partially_paid" | "pay_later"
      : false;
  const deliveryStatus = data.deliveryStatus === null || data.deliveryStatus === undefined || data.deliveryStatus === ""
    ? (requireDeliveryStatus ? false : "pending")
    : typeof data.deliveryStatus === "string" && deliveryStatuses.has(data.deliveryStatus)
      ? data.deliveryStatus as "pending" | "delivered"
      : false;
  const paymentAmount = data.paymentAmount === null || data.paymentAmount === undefined || data.paymentAmount === ""
    ? null
    : Number(data.paymentAmount);

  if (!studentId || !challengeTypeId || !packCount || packCount > 10) {
    return { error: "Valid student, challenge type, and pack count (1 to 10) are required." };
  }
  if (name.length > 160 || houseName.length > 200 || address.length > 500 || mahall.length > 200 || phoneNo.length > 40 || whatsappNo.length > 40) {
    return { error: "Booking details exceed the allowed length." };
  }
  if (paymentStatus === false || deliveryStatus === false) {
    return { error: "Payment or delivery status is invalid." };
  }
  if (paymentAmount !== null && (!Number.isFinite(paymentAmount) || paymentAmount <= 0)) {
    return { error: "Payment amount must be greater than zero." };
  }
  if (paymentStatus === "partially_paid" && paymentAmount === null) {
    return { error: "Enter the amount paid for a partial payment." };
  }

  const phoneNormalized = normalizePhone(phoneNo);
  if (!phoneNormalized || phoneNormalized.length < 7 || phoneNormalized.length > 15) {
    return { error: "Enter a valid phone number." };
  }
  return {
    value: {
      studentId,
      challengeTypeId,
      packCount,
      name,
      houseName,
      address,
      mahall,
      phoneNo,
      whatsappNo,
      phoneNormalized,
      paymentAmount: paymentStatus === "partially_paid" ? paymentAmount : null,
      paymentStatus,
      deliveryStatus,
    },
  };
}

function databaseError(res: Response, error: unknown, fallback: string) {
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : "";
  if (code === "23505") {
    res.status(409).json({ error: "This phone number already has a booking. Each number can be registered only once across all quotas." });
    return;
  }
  const message = error instanceof Error ? error.message : fallback;
  res.status(500).json({ error: message });
}

router.get("/", async (req: Request, res: Response) => {
  const studentId = positiveInteger(req.query.studentId);
  if (!studentId) {
    res.status(400).json({ error: "A valid studentId is required." });
    return;
  }
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
    return;
  }
  try {
    await ensureBookingsTable();
    const sql = getSql();
    const rows = await sql`
      SELECT id, student_id, challenge_type_id, pack_count, name, house_name, address, mahall,
        phone_no, whatsapp_no, payment_amount::float8 AS payment_amount,
        payment_status, delivery_status, cashback_claimed, created_at::text AS created_at
      FROM challenge_bookings
      WHERE student_id = ${studentId}
      ORDER BY created_at DESC, id DESC
    ` as BookingRow[];
    res.json({ bookings: rows.map(toBooking) });
  } catch (error) {
    databaseError(res, error, "Failed to load bookings.");
  }
});

router.post("/", async (req: Request, res: Response) => {
  const parsed = readBookingInput(req.body, false);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
    return;
  }
  try {
    await ensureBookingsTable();
    const value = parsed.value;
    const sql = getSql();
    const [duplicate] = await sql`
      SELECT id FROM challenge_bookings WHERE phone_normalized = ${value.phoneNormalized} LIMIT 1
    ` as Array<{ id: number }>;
    if (duplicate) {
      res.status(409).json({ error: "This phone number already has a booking. Each number can be registered only once across all quotas." });
      return;
    }
    const [quota] = await sql`
      SELECT COALESCE(SUM(pack_count), 0)::int AS booked
      FROM challenge_bookings
      WHERE student_id = ${value.studentId} AND challenge_type_id = ${value.challengeTypeId}
    ` as [{ booked: number }];
    if (Number(quota?.booked ?? 0) + value.packCount > 10) {
      res.status(409).json({ error: "This booking would exceed the 10-pack quota." });
      return;
    }
    const [row] = await sql`
      INSERT INTO challenge_bookings (
        student_id, challenge_type_id, pack_count, name, house_name, address, mahall,
        phone_no, whatsapp_no, phone_normalized, payment_amount,
        payment_status, delivery_status
      ) VALUES (
        ${value.studentId}, ${value.challengeTypeId}, ${value.packCount},
        ${value.name}, ${value.houseName}, ${value.address}, ${value.mahall}, ${value.phoneNo}, ${value.whatsappNo},
        ${value.phoneNormalized}, ${value.paymentAmount}, ${value.paymentStatus},
        ${value.deliveryStatus}
      )
      RETURNING id, student_id, challenge_type_id, pack_count, name, house_name, address, mahall,
        phone_no, whatsapp_no, payment_amount::float8 AS payment_amount,
        payment_status, delivery_status, cashback_claimed, created_at::text AS created_at
    ` as BookingRow[];
    const targetWhatsapp = value.whatsappNo || value.phoneNo;
    if (targetWhatsapp) {
      // Keep the request alive until WhatsApp has had a chance to send. A
      // fire-and-forget task can be stopped as soon as a serverless response
      // is returned (for example, on Vercel).
      await sendSavedWhatsappTemplate(targetWhatsapp).catch((err) => {
        console.warn("Could not send WhatsApp booking confirmation:", err);
      });
      if (value.paymentStatus === "paid") {
        await sendSavedWhatsappTemplate(targetWhatsapp, "payment_receipt", {
          name: row.name,
          houseName: row.house_name,
          address: row.address,
          mahall: row.mahall,
          orderCount: Number(row.pack_count),
        }).catch((err) => {
          console.warn("Could not send WhatsApp payment receipt:", err);
        });
      }
    }
    res.status(201).json({ booking: toBooking(row) });
  } catch (error) {
    databaseError(res, error, "Failed to create booking.");
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = positiveInteger(req.params.id);
  if (!id) {
    res.status(400).json({ error: "A valid booking id is required." });
    return;
  }
  const parsed = readBookingInput(req.body, true);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
    return;
  }
  try {
    await ensureBookingsTable();
    const value = parsed.value;
    const sql = getSql();
    const [duplicate] = await sql`
      SELECT id FROM challenge_bookings
      WHERE phone_normalized = ${value.phoneNormalized} AND id <> ${id}
      LIMIT 1
    ` as Array<{ id: number }>;
    if (duplicate) {
      res.status(409).json({ error: "This phone number already has a booking. Each number can be registered only once across all quotas." });
      return;
    }
    const [quota] = await sql`
      SELECT COALESCE(SUM(pack_count), 0)::int AS booked
      FROM challenge_bookings
      WHERE student_id = ${value.studentId} AND challenge_type_id = ${value.challengeTypeId} AND id <> ${id}
    ` as [{ booked: number }];
    if (Number(quota?.booked ?? 0) + value.packCount > 10) {
      res.status(409).json({ error: "This booking would exceed the 10-pack quota." });
      return;
    }
    const [existingBooking] = await sql`
      SELECT payment_status FROM challenge_bookings
      WHERE id = ${id} AND student_id = ${value.studentId}
    ` as Array<{ payment_status: string | null }>;
    if (!existingBooking) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    const [row] = await sql`
      UPDATE challenge_bookings SET
        student_id = ${value.studentId}, challenge_type_id = ${value.challengeTypeId},
        pack_count = ${value.packCount}, name = ${value.name}, house_name = ${value.houseName},
        address = ${value.address}, mahall = ${value.mahall},
        phone_no = ${value.phoneNo}, whatsapp_no = ${value.whatsappNo},
        phone_normalized = ${value.phoneNormalized}, payment_amount = ${value.paymentAmount},
        payment_status = ${value.paymentStatus}, delivery_status = ${value.deliveryStatus}
      WHERE id = ${id} AND student_id = ${value.studentId}
      RETURNING id, student_id, challenge_type_id, pack_count, name, house_name, address, mahall,
        phone_no, whatsapp_no, payment_amount::float8 AS payment_amount,
        payment_status, delivery_status, cashback_claimed, created_at::text AS created_at
    ` as BookingRow[];
    if (!row) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (value.paymentStatus === "paid" && existingBooking.payment_status !== "paid") {
      const targetWhatsapp = value.whatsappNo || value.phoneNo;
      if (targetWhatsapp) {
        await sendSavedWhatsappTemplate(targetWhatsapp, "payment_receipt", {
          name: row.name,
          houseName: row.house_name,
          address: row.address,
          mahall: row.mahall,
          orderCount: Number(row.pack_count),
        }).catch((err) => {
          console.warn("Could not send WhatsApp payment receipt:", err);
        });
      }
    }
    res.json({ booking: toBooking(row) });
  } catch (error) {
    databaseError(res, error, "Failed to update booking.");
  }
});

router.post("/:id/claim-cashback", async (req: Request, res: Response) => {
  const id = positiveInteger(req.params.id);
  const studentId = positiveInteger(req.body?.studentId);
  if (!id || !studentId) {
    res.status(400).json({ error: "Valid booking id and student id are required." });
    return;
  }
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
    return;
  }
  try {
    await ensureBookingsTable();
    await ensurePeopleTables();
    const sql = getSql();
    const [existing] = await sql`
      SELECT b.id, b.student_id, b.payment_status, b.delivery_status, b.cashback_claimed, t.name AS type_name
      FROM challenge_bookings b
      LEFT JOIN challenge_types t ON t.id = b.challenge_type_id
      WHERE b.id = ${id} AND b.student_id = ${studentId}
    ` as Array<{
      id: number;
      student_id: number;
      payment_status: string | null;
      delivery_status: string;
      cashback_claimed: boolean;
      type_name: string | null;
    }>;
    if (!existing) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (!existing.type_name?.trim().toLowerCase().startsWith("mahall")) {
      res.status(400).json({ error: "Cashback is only available for Mahall bookings." });
      return;
    }
    if (existing.payment_status !== "paid" || existing.delivery_status !== "delivered") {
      res.status(400).json({ error: "Complete full payment and delivery (10/10rs) before claiming." });
      return;
    }
    const [row] = await sql`
      UPDATE challenge_bookings
      SET cashback_claimed = TRUE
      WHERE id = ${id} AND student_id = ${studentId}
      RETURNING id, student_id, challenge_type_id, pack_count, name, house_name, address, mahall,
        phone_no, whatsapp_no, payment_amount::float8 AS payment_amount,
        payment_status, delivery_status, cashback_claimed, created_at::text AS created_at
    ` as BookingRow[];
    const [account] = await cashbackSummary(studentId);
    res.json({ booking: toBooking(row), account });
  } catch (error) {
    databaseError(res, error, "Failed to claim cashback.");
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = positiveInteger(req.params.id);
  const studentId = positiveInteger(req.query.studentId);
  if (!id || !studentId) {
    res.status(400).json({ error: "Valid booking and student ids are required." });
    return;
  }
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
    return;
  }
  try {
    await ensureBookingsTable();
    const sql = getSql();
    const rows = await sql`
      DELETE FROM challenge_bookings WHERE id = ${id} AND student_id = ${studentId}
      RETURNING id
    `;
    if (!rows.length) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    res.json({ deleted: id });
  } catch (error) {
    databaseError(res, error, "Failed to delete booking.");
  }
});

export default router;
