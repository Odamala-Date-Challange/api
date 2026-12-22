import { neon } from "@neondatabase/serverless";

export interface Greeting {
  id: number;
  message: string;
  author: string;
  created_at: string;
}

export interface BookingRow {
  id: number;
  student_id: number;
  challenge_type_id: number;
  pack_count: number;
  name: string;
  house_name: string;
  address: string;
  mahall: string;
  phone_no: string | null;
  whatsapp_no: string | null;
  phone_normalized: string | null;
  payment_amount: number | null;
  payment_status: "paid" | "partially_paid" | "pay_later" | null;
  delivery_status: "pending" | "delivered";
  cashback_claimed: boolean;
  created_at: string;
}

export interface StudentRow {
  id: number;
  admission_no: string;
  name: string;
  phone_number: string;
  student_class: string;
  roles: string[];
  created_at: string;
}

export interface ChallengeTypeRow {
  id: number;
  name: string;
  serial_code: string;
  created_at: string;
}

export function isDatabaseConfigured(): boolean {
  const url = process.env.DATABASE_URL;
  return Boolean(url && url.trim().length > 0 && !url.includes("your-neon-host"));
}

export function getSql() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL environment variable is not set.");
  }
  return neon(url);
}

/**
 * Ensures the greetings table exists in Neon PostgreSQL and seeds
 * an initial "Hello, World!" entry on first run.
 */
export async function ensureGreetingsTable() {
  const sql = getSql();

  await sql`
    CREATE TABLE IF NOT EXISTS greetings (
      id SERIAL PRIMARY KEY,
      message TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT 'World',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  const [{ count }] = (await sql`
    SELECT COUNT(*)::int AS count FROM greetings
  `) as [{ count: number }];

  if (count === 0) {
    await sql`
      INSERT INTO greetings (message, author)
      VALUES ('Hello, World!', 'NeonDB')
    `;
  }
}

let bookingsTablePromise: Promise<void> | undefined;

export function ensureBookingsTable(): Promise<void> {
  if (!bookingsTablePromise) {
    bookingsTablePromise = (async () => {
      const sql = getSql();
      await sql`
    CREATE TABLE IF NOT EXISTS challenge_bookings (
      id SERIAL PRIMARY KEY,
      student_id INTEGER NOT NULL,
      challenge_type_id INTEGER NOT NULL,
      pack_count INTEGER NOT NULL CHECK (pack_count >= 1),
      name TEXT NOT NULL DEFAULT '',
      house_name TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      mahall TEXT NOT NULL DEFAULT '',
      phone_no TEXT,
      whatsapp_no TEXT,
      phone_normalized TEXT,
      payment_amount NUMERIC(12, 2),
      payment_status TEXT CHECK (payment_status IN ('paid', 'partially_paid', 'pay_later')),
      delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'delivered')),
      cashback_claimed BOOLEAN NOT NULL DEFAULT FALSE,
      wa_booking_sent BOOLEAN NOT NULL DEFAULT FALSE,
      wa_receipt_sent BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
      await sql`ALTER TABLE challenge_bookings DROP CONSTRAINT IF EXISTS challenge_bookings_pack_count_check`;
      await sql`ALTER TABLE challenge_bookings ADD COLUMN IF NOT EXISTS house_name TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE challenge_bookings ADD COLUMN IF NOT EXISTS mahall TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE challenge_bookings ADD COLUMN IF NOT EXISTS cashback_claimed BOOLEAN NOT NULL DEFAULT FALSE`;
      await sql`ALTER TABLE challenge_bookings ADD COLUMN IF NOT EXISTS wa_booking_sent BOOLEAN NOT NULL DEFAULT FALSE`;
      await sql`ALTER TABLE challenge_bookings ADD COLUMN IF NOT EXISTS wa_receipt_sent BOOLEAN NOT NULL DEFAULT FALSE`;
      await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS challenge_bookings_phone_normalized_key
    ON challenge_bookings (phone_normalized)
    WHERE phone_normalized IS NOT NULL AND phone_normalized <> ''
  `;
    })().catch((error) => {
      bookingsTablePromise = undefined;
      throw error;
    });
  }
  return bookingsTablePromise;
}

let peopleTablesPromise: Promise<void> | undefined;

export function ensurePeopleTables(): Promise<void> {
  // Several frontend views can request students at once. Share the initial
  // DDL so concurrent CREATE TABLE IF NOT EXISTS calls do not race in Postgres.
  if (!peopleTablesPromise) {
    peopleTablesPromise = (async () => {
      const sql = getSql();
      await sql`
    CREATE TABLE IF NOT EXISTS challenge_students (
      id SERIAL PRIMARY KEY,
      admission_no TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      phone_number TEXT NOT NULL,
      student_class TEXT NOT NULL,
      roles JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
      `;
      await sql`
    CREATE TABLE IF NOT EXISTS challenge_types (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      serial_code TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
      `;
      await sql`
    CREATE TABLE IF NOT EXISTS challenge_owners (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
      `;
      await sql`
    CREATE TABLE IF NOT EXISTS challenge_cashback_payouts (
      student_id INTEGER PRIMARY KEY REFERENCES challenge_students(id) ON DELETE CASCADE,
      paid_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
      `;
    })().catch((error) => {
      // A transient database failure should be retried on the next request.
      peopleTablesPromise = undefined;
      throw error;
    });
  }
  return peopleTablesPromise;
}

let whatsappTablesPromise: Promise<void> | undefined;

export function ensureWhatsappTables(): Promise<void> {
  if (!whatsappTablesPromise) {
    whatsappTablesPromise = (async () => {
      const sql = getSql();
      await sql`
    CREATE TABLE IF NOT EXISTS whatsapp_templates (
      id INTEGER PRIMARY KEY DEFAULT 1,
      image_url TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
      await sql`
    CREATE TABLE IF NOT EXISTS whatsapp_event_templates (
      event TEXT PRIMARY KEY CHECK (event IN ('booking', 'payment_receipt')),
      image_url TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      pack_templates JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
      await sql`
    ALTER TABLE whatsapp_event_templates
    ADD COLUMN IF NOT EXISTS pack_templates JSONB NOT NULL DEFAULT '[]'::jsonb
  `;
      await sql`
    CREATE TABLE IF NOT EXISTS whatsapp_auth (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `;
      await sql`
    CREATE TABLE IF NOT EXISTS whatsapp_session (
      id INTEGER PRIMARY KEY DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'disconnected',
      qr TEXT,
      connected_at TIMESTAMPTZ,
      phone_number TEXT,
      push_name TEXT,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
    })().catch((error) => {
      whatsappTablesPromise = undefined;
      throw error;
    });
  }
  return whatsappTablesPromise;
}
