import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Router, Request, Response } from "express";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { ensureWhatsappTables, getSql, isDatabaseConfigured } from "./db.js";

const AUTH_DIR = path.join(process.cwd(), ".whatsapp-auth");
const logger = pino({ level: "silent" });

type ConnectionStatus = "disconnected" | "connecting" | "qr" | "connected";

interface WhatsappState {
  status: ConnectionStatus;
  qr: string | null;
  connectedAt: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  lastError: string | null;
}

const state: WhatsappState = {
  status: "disconnected",
  qr: null,
  connectedAt: null,
  phoneNumber: null,
  pushName: null,
  lastError: null,
};

let sock: WASocket | null = null;
let startingPromise: Promise<void> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let explicitlyStopped = false;

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function extractPhoneNumber(jid: string | undefined): string | null {
  if (!jid) return null;
  const userPart = jid.split("@")[0]?.split(":")[0] ?? "";
  return userPart || null;
}

async function clearAuthDirectory() {
  await rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
}

function teardownSocket() {
  clearReconnectTimer();
  if (sock) {
    try {
      sock.ev.removeAllListeners("connection.update");
      sock.ev.removeAllListeners("creds.update");
      sock.end(undefined);
    } catch {
      // Ignore socket close errors during teardown.
    }
    sock = null;
  }
}

async function startWhatsappSocket() {
  if (startingPromise) {
    return startingPromise;
  }

  startingPromise = (async () => {
    explicitlyStopped = false;
    teardownSocket();
    state.status = "connecting";
    state.lastError = null;

    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version: [number, number, number] | undefined;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      // Fall back to Baileys bundled version if version lookup fails.
    }

    const currentSock = makeWASocket({
      auth: authState,
      ...(version ? { version } : {}),
      browser: Browsers.ubuntu("Chrome"),
      logger,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    sock = currentSock;

    currentSock.ev.on("creds.update", saveCreds);

    currentSock.ev.on("connection.update", async (update) => {
      if (sock !== currentSock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        state.status = "qr";
        state.qr = qr;
        state.lastError = null;
      }

      if (connection === "open") {
        state.status = "connected";
        state.qr = null;
        state.connectedAt = state.connectedAt ?? new Date().toISOString();
        state.phoneNumber = extractPhoneNumber(currentSock.user?.id);
        state.pushName = currentSock.user?.name ?? null;
        state.lastError = null;
        return;
      }

      if (connection === "close") {
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        if (explicitlyStopped || isLoggedOut) {
          sock = null;
          state.status = "disconnected";
          state.qr = null;
          state.connectedAt = null;
          state.phoneNumber = null;
          state.pushName = null;
          state.lastError = isLoggedOut && !explicitlyStopped
            ? "WhatsApp session was logged out from the phone."
            : null;
          await clearAuthDirectory();
          return;
        }

        // Reconnect automatically on transient network errors or 515 stream restarts after QR scan.
        state.status = "connecting";
        clearReconnectTimer();
        reconnectTimer = setTimeout(() => {
          void startWhatsappSocket().catch((error) => {
            state.status = "disconnected";
            state.lastError = error instanceof Error ? error.message : "Failed to reconnect WhatsApp.";
          });
        }, 1500);
      }
    });
  })().finally(() => {
    startingPromise = null;
  });

  return startingPromise;
}

export async function initWhatsappIfLinked() {
  if (existsSync(path.join(AUTH_DIR, "creds.json"))) {
    try {
      await startWhatsappSocket();
    } catch (error) {
      state.status = "disconnected";
      state.lastError = error instanceof Error ? error.message : "Could not restore WhatsApp session.";
    }
  }
}

function toWhatsappJid(rawPhone: string): string | null {
  const digits = rawPhone.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  return `${normalized}@s.whatsapp.net`;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function sendMediaOrText(jid: string, imageUrl: string, message: string) {
  if (!sock || state.status !== "connected") {
    throw new Error("WhatsApp is not connected.");
  }
  if (imageUrl) {
    await sock.sendMessage(jid, {
      image: { url: imageUrl },
      caption: message,
    });
  } else {
    await sock.sendMessage(jid, { text: message });
  }
}

export async function sendSavedWhatsappTemplate(rawPhone: string): Promise<void> {
  if (!sock || state.status !== "connected") return;
  const jid = toWhatsappJid(rawPhone);
  if (!jid || !isDatabaseConfigured()) return;

  await ensureWhatsappTables();
  const sql = getSql();
  const [row] = (await sql`
    SELECT image_url, message
    FROM whatsapp_templates
    WHERE id = 1
  `) as Array<{ image_url: string; message: string }>;

  const imageUrl = row?.image_url?.trim() ?? "";
  const message = row?.message?.trim() ?? "";
  if (!imageUrl && !message) return;
  if (imageUrl && !isValidHttpUrl(imageUrl)) return;

  await sendMediaOrText(jid, imageUrl, message);
}

const router = Router();

router.get("/status", (_req: Request, res: Response) => {
  res.json({ ...state });
});

router.post("/connect", async (req: Request, res: Response) => {
  const forceRefresh = Boolean((req.body as { refresh?: unknown } | undefined)?.refresh);
  try {
    if (forceRefresh && state.status !== "connected") {
      teardownSocket();
      await clearAuthDirectory();
      state.qr = null;
    }

    if (state.status !== "connected") {
      await startWhatsappSocket();
    }
    res.json({ ...state });
  } catch (error) {
    state.status = "disconnected";
    state.lastError = error instanceof Error ? error.message : "Could not start WhatsApp QR session.";
    res.status(500).json({ error: state.lastError, ...state });
  }
});

router.post("/stop", async (_req: Request, res: Response) => {
  explicitlyStopped = true;
  clearReconnectTimer();
  const activeSock = sock;
  sock = null;

  if (activeSock) {
    try {
      await activeSock.logout();
    } catch {
      // Ignore logout failure if socket is not fully open.
    }
    try {
      activeSock.end(undefined);
    } catch {
      // Ignore socket end failure.
    }
  }

  await clearAuthDirectory();
  state.status = "disconnected";
  state.qr = null;
  state.connectedAt = null;
  state.phoneNumber = null;
  state.pushName = null;
  state.lastError = null;

  res.json({ ...state });
});

router.get("/template", async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }

  try {
    await ensureWhatsappTables();
    const sql = getSql();
    const [row] = (await sql`
      SELECT image_url, message, updated_at::text AS updated_at
      FROM whatsapp_templates
      WHERE id = 1
    `) as Array<{ image_url: string; message: string; updated_at: string }>;

    res.json({
      template: {
        imageUrl: row?.image_url ?? "",
        message: row?.message ?? "",
        updatedAt: row?.updated_at ?? null,
      },
    });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Could not load WhatsApp template.",
    });
  }
});

router.put("/template", async (req: Request, res: Response) => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }

  const body = (req.body ?? {}) as { imageUrl?: unknown; message?: unknown };
  const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";

  if (imageUrl && !isValidHttpUrl(imageUrl)) {
    res.status(400).json({ error: "Enter a valid http:// or https:// image URL." });
    return;
  }
  if (!imageUrl && !message) {
    res.status(400).json({ error: "Enter an image link or a message to save." });
    return;
  }
  if (imageUrl.length > 1000 || message.length > 4000) {
    res.status(400).json({ error: "Template image URL or message is too long." });
    return;
  }

  try {
    await ensureWhatsappTables();
    const sql = getSql();
    const [row] = (await sql`
      INSERT INTO whatsapp_templates (id, image_url, message, updated_at)
      VALUES (1, ${imageUrl}, ${message}, NOW())
      ON CONFLICT (id) DO UPDATE SET
        image_url = EXCLUDED.image_url,
        message = EXCLUDED.message,
        updated_at = NOW()
      RETURNING image_url, message, updated_at::text AS updated_at
    `) as Array<{ image_url: string; message: string; updated_at: string }>;

    res.json({
      template: {
        imageUrl: row.image_url,
        message: row.message,
        updatedAt: row.updated_at,
      },
    });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Could not save WhatsApp template.",
    });
  }
});

router.post("/send", async (req: Request, res: Response) => {
  if (!sock || state.status !== "connected") {
    res.status(400).json({ error: "WhatsApp is not connected. Scan the QR code first." });
    return;
  }

  const body = (req.body ?? {}) as {
    phoneNo?: unknown;
    imageUrl?: unknown;
    message?: unknown;
  };
  const phoneNo = typeof body.phoneNo === "string" ? body.phoneNo.trim() : "";
  const jid = toWhatsappJid(phoneNo);
  if (!jid) {
    res.status(400).json({ error: "Enter a valid phone number to send to." });
    return;
  }

  let imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : "";
  let message = typeof body.message === "string" ? body.message.trim() : "";

  if (!imageUrl && !message && isDatabaseConfigured()) {
    await ensureWhatsappTables();
    const sql = getSql();
    const [row] = (await sql`
      SELECT image_url, message
      FROM whatsapp_templates
      WHERE id = 1
    `) as Array<{ image_url: string; message: string }>;
    imageUrl = row?.image_url ?? "";
    message = row?.message ?? "";
  }

  if (!imageUrl && !message) {
    res.status(400).json({ error: "Save an image link or message before sending." });
    return;
  }
  if (imageUrl && !isValidHttpUrl(imageUrl)) {
    res.status(400).json({ error: "Image URL must start with http:// or https://." });
    return;
  }

  try {
    if (imageUrl) {
      await sock.sendMessage(jid, {
        image: { url: imageUrl },
        caption: message,
      });
    } else {
      await sock.sendMessage(jid, { text: message });
    }
    res.json({ sent: true, jid });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to send WhatsApp message.",
    });
  }
});

export default router;
