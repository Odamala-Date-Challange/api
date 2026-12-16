import { Router, type Request, type Response } from "express";
import { BookingRow, ensureBookingsTable, getSql, isDatabaseConfigured } from "./db.js";
import { sendSavedWhatsappTemplate } from "./whatsapp.js";

const router = Router();
const paymentStatuses = new Set(["paid", "partially_paid", "pay_later"]);
const deliveryStatuses = new Set(["pending", "delivered"]);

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
        payment_status, delivery_status, created_at::text AS created_at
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
        payment_status, delivery_status, created_at::text AS created_at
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
        payment_status, delivery_status, created_at::text AS created_at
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
