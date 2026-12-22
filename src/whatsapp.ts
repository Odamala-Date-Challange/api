import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Router, Request, Response } from "express";
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion,
  initAuthCreds,
  proto,
  useMultiFileAuthState,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { ensureBookingsTable, ensureWhatsappTables, getSql, isDatabaseConfigured } from "./db.js";

const TMP_AUTH_DIR = path.join(os.tmpdir(), "challange-whatsapp-auth");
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
const statusWaiters = new Set<() => void>();

function notifyStatusWaiters() {
  for (const resolve of statusWaiters) {
    resolve();
  }
  statusWaiters.clear();
}

function waitForCondition(predicate: () => boolean, timeoutMs: number): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      if (predicate()) {
        settled = true;
        clearTimeout(timer);
        statusWaiters.delete(done);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      statusWaiters.delete(done);
      resolve();
    }, timeoutMs);
    statusWaiters.add(done);
  });
}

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

async function persistSessionState() {
  notifyStatusWaiters();
  if (!isDatabaseConfigured()) return;
  if (state.status === "connecting") return;
  try {
    await ensureWhatsappTables();
    const sql = getSql();
    await sql`
      INSERT INTO whatsapp_session (
        id, status, qr, connected_at, phone_number, push_name, last_error, updated_at
      )
      VALUES (
        1, ${state.status}, ${state.qr}, ${state.connectedAt},
        ${state.phoneNumber}, ${state.pushName}, ${state.lastError}, NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status,
        qr = EXCLUDED.qr,
        connected_at = EXCLUDED.connected_at,
        phone_number = EXCLUDED.phone_number,
        push_name = EXCLUDED.push_name,
        last_error = EXCLUDED.last_error,
        updated_at = NOW()
    `;
  } catch {
    // Ignore DB session persistence errors so socket lifecycle continues.
  }
}

async function clearAuthStorage() {
  await rm(TMP_AUTH_DIR, { recursive: true, force: true }).catch(() => {});
  if (!isDatabaseConfigured()) return;
  try {
    await ensureWhatsappTables();
    const sql = getSql();
    await sql`DELETE FROM whatsapp_auth`;
  } catch {
    // Ignore DB clear errors.
  }
}

async function hasSavedAuthCreds(): Promise<boolean> {
  if (!isDatabaseConfigured()) {
    return existsSync(path.join(TMP_AUTH_DIR, "creds.json"));
  }
  try {
    await ensureWhatsappTables();
    const sql = getSql();
    const [row] = (await sql`
      SELECT value FROM whatsapp_auth WHERE key = 'creds'
    `) as Array<{ value: string }>;
    if (!row?.value) return false;
    const parsed = JSON.parse(row.value, BufferJSON.reviver) as Partial<AuthenticationCreds>;
    return Boolean(parsed?.registered || parsed?.me?.id);
  } catch {
    return false;
  }
}

async function usePostgresAuthState(): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  if (!isDatabaseConfigured()) {
    return useMultiFileAuthState(TMP_AUTH_DIR);
  }

  await ensureWhatsappTables();
  const sql = getSql();
  const memoryCache = new Map<string, unknown>();

  const rows = (await sql`
    SELECT key, value FROM whatsapp_auth
  `) as Array<{ key: string; value: string }>;
  for (const row of rows) {
    try {
      memoryCache.set(row.key, JSON.parse(row.value, BufferJSON.reviver));
    } catch {
      // Skip malformed cached entry.
    }
  }

  const writeData = async (key: string, data: unknown): Promise<void> => {
    memoryCache.set(key, data);
    const serialized = JSON.stringify(data, BufferJSON.replacer);
    await sql`
      INSERT INTO whatsapp_auth (key, value)
      VALUES (${key}, ${serialized})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;
  };

  const removeData = async (key: string): Promise<void> => {
    memoryCache.delete(key);
    await sql`DELETE FROM whatsapp_auth WHERE key = ${key}`;
  };

  const creds = (memoryCache.get("creds") as AuthenticationCreds | undefined) ?? initAuthCreds();
  memoryCache.set("creds", creds);

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          for (const id of ids) {
            let value = memoryCache.get(`${type}-${id}`);
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(
                value as Record<string, unknown>,
              );
            }
            if (value !== null && value !== undefined) {
              data[id] = value as SignalDataTypeMap[T];
            }
          }
          return data;
        },
        set: async (data) => {
          const tasks: Promise<void>[] = [];
          for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            const categoryData = data[category];
            if (!categoryData) continue;
            for (const id of Object.keys(categoryData)) {
              const value = categoryData[id];
              const key = `${category}-${id}`;
              if (value) {
                memoryCache.set(key, value);
                tasks.push(writeData(key, value).catch(() => {}));
              } else {
                memoryCache.delete(key);
                tasks.push(removeData(key).catch(() => {}));
              }
            }
          }
          void Promise.all(tasks);
        },
      },
    },
    saveCreds: () => writeData("creds", creds),
  };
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
    await persistSessionState();

    const { state: authState, saveCreds } = await usePostgresAuthState();
    let version: [number, number, number] | undefined;
    try {
      const latest = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("version timeout")), 2500)),
      ]);
      version = latest.version;
    } catch {
      // Fall back to Baileys bundled version if version lookup is slow or fails.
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

    let pendingCredsSave: Promise<void> = Promise.resolve();
    currentSock.ev.on("creds.update", () => {
      pendingCredsSave = pendingCredsSave.then(() => saveCreds()).catch(() => {});
    });

    currentSock.ev.on("connection.update", async (update) => {
      if (sock !== currentSock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        state.status = "qr";
        state.qr = qr;
        state.lastError = null;
        await persistSessionState();
      }

      if (connection === "open") {
        await pendingCredsSave;
        state.status = "connected";
        state.qr = null;
        state.connectedAt = state.connectedAt ?? new Date().toISOString();
        state.phoneNumber = extractPhoneNumber(currentSock.user?.id);
        state.pushName = currentSock.user?.name ?? null;
        state.lastError = null;
        await persistSessionState();
        return;
      }

      if (connection === "close") {
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isReplaced = statusCode === DisconnectReason.connectionReplaced;

        if (isReplaced) {
          sock = null;
          state.status = "disconnected";
          state.qr = null;
          state.lastError = "WhatsApp is connected on another server/window. Close duplicate backend instances and click Refresh QR.";
          await persistSessionState();
          return;
        }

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
          await clearAuthStorage();
          await persistSessionState();
          return;
        }

        // Reconnect automatically on transient network errors or 515 stream restarts after QR scan.
        state.status = "connecting";
        await persistSessionState();
        clearReconnectTimer();
        reconnectTimer = setTimeout(() => {
          void startWhatsappSocket().catch(async (error) => {
            state.status = "disconnected";
            state.lastError = error instanceof Error ? error.message : "Failed to reconnect WhatsApp.";
            await persistSessionState();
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
  if (await hasSavedAuthCreds()) {
    try {
      await startWhatsappSocket();
    } catch (error) {
      state.status = "disconnected";
      state.lastError = error instanceof Error ? error.message : "Could not restore WhatsApp session.";
      await persistSessionState();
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

const imageBufferCache = new Map<string, { buffer: Buffer; mimetype: string; fetchedAt: number }>();

async function fetchImageCached(imageUrl: string): Promise<{ buffer: Buffer; mimetype: string }> {
  const cached = imageBufferCache.get(imageUrl);
  if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
    return { buffer: cached.buffer, mimetype: cached.mimetype };
  }
  const imgResponse = await fetch(imageUrl);
  if (!imgResponse.ok) {
    throw new Error(`Could not fetch image (${imgResponse.status}) from ${imageUrl}`);
  }
  const mimetype = imgResponse.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
  const buffer = Buffer.from(await imgResponse.arrayBuffer());
  imageBufferCache.set(imageUrl, { buffer, mimetype, fetchedAt: Date.now() });
  return { buffer, mimetype };
}

async function sendMediaOrText(jid: string, imageUrl: string, message: string) {
  if (!sock || state.status !== "connected") {
    throw new Error("WhatsApp is not connected.");
  }
  if (imageUrl) {
    const { buffer, mimetype } = await fetchImageCached(imageUrl);
    await sock.sendMessage(jid, {
      image: buffer,
      mimetype,
      caption: message,
    });
  } else {
    await sock.sendMessage(jid, { text: message });
  }
}

async function ensureConnectedForSend(forceReconnect = false): Promise<boolean> {
  if (!forceReconnect && sock && state.status === "connected") return true;
  if (!(await hasSavedAuthCreds())) return false;
  if (forceReconnect) {
    teardownSocket();
    state.status = "disconnected";
  }
  await startWhatsappSocket();
  await waitForCondition(() => state.status === "connected" || state.status === "disconnected" || Boolean(state.lastError), 12000);
  return Boolean(sock && state.status === "connected");
}

export type WhatsappTemplateEvent = "booking" | "payment_receipt";
export interface WhatsappPackTemplate {
  packCount: number;
  imageUrl: string;
  message: string;
}
export interface WhatsappTemplateValues {
  name?: string;
  houseName?: string;
  address?: string;
  mahall?: string;
  orderCount?: number;
}

function normalizePackTemplates(raw: unknown): WhatsappPackTemplate[] {
  if (!Array.isArray(raw)) return [];
  const items: WhatsappPackTemplate[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as { packCount?: unknown; imageUrl?: unknown; message?: unknown };
    const packCount = Number(candidate.packCount);
    const imageUrl = typeof candidate.imageUrl === "string" ? candidate.imageUrl.trim() : "";
    const message = typeof candidate.message === "string" ? candidate.message.trim() : "";
    if (!Number.isInteger(packCount) || packCount < 1) continue;
    if (!imageUrl && !message) continue;
    items.push({ packCount, imageUrl, message });
  }
  return items;
}

export async function sendSavedWhatsappTemplate(
  rawPhone: string,
  event: WhatsappTemplateEvent = "booking",
  values: WhatsappTemplateValues = {},
): Promise<boolean> {
  if (!(await ensureConnectedForSend())) return false;
  const jid = toWhatsappJid(rawPhone);
  if (!jid || !isDatabaseConfigured()) return false;

  await ensureWhatsappTables();
  const sql = getSql();
  let [row] = (await sql`
    SELECT image_url, message, pack_templates
    FROM whatsapp_event_templates
    WHERE event = ${event}
  `) as Array<{ image_url: string; message: string; pack_templates?: unknown }>;
  // Preserve the existing saved message as the booking confirmation when
  // upgrading a database that has not saved event-specific templates yet.
  if (!row && event === "booking") {
    [row] = (await sql`
      SELECT image_url, message FROM whatsapp_templates WHERE id = 1
    `) as Array<{ image_url: string; message: string; pack_templates?: unknown }>;
  }

  const packTemplates = normalizePackTemplates(row?.pack_templates);
  const matchedPack = event === "payment_receipt" && values.orderCount !== undefined
    ? packTemplates.find((entry) => entry.packCount === values.orderCount)
    : undefined;

  const imageUrl = (matchedPack ? matchedPack.imageUrl : row?.image_url?.trim()) ?? "";
  const message = (matchedPack ? matchedPack.message : row?.message?.trim()) ?? "";
  if (!imageUrl && !message) return false;
  if (imageUrl && !isValidHttpUrl(imageUrl)) return false;

  const replacements: Record<string, string> = {
    name: values.name ?? "",
    houseName: values.houseName ?? "",
    address: values.address ?? "",
    location: values.houseName || values.address || values.mahall || "",
    orderCount: values.orderCount === undefined ? "" : String(values.orderCount),
  };
  const personalizedMessage = message.replace(/\{(name|houseName|address|location|orderCount)\}/g, (_token, key: string) => replacements[key] ?? "");
  await sendMediaOrText(jid, imageUrl, personalizedMessage);
  return true;
}

function isWhatsappTemplateEvent(value: string): value is WhatsappTemplateEvent {
  return value === "booking" || value === "payment_receipt";
}

const router = Router();

router.get("/status", async (_req: Request, res: Response) => {
  if (state.status === "disconnected" && isDatabaseConfigured()) {
    try {
      await ensureWhatsappTables();
      const sql = getSql();
      const [row] = (await sql`
        SELECT status, qr, connected_at::text AS connected_at, phone_number, push_name, last_error
        FROM whatsapp_session
        WHERE id = 1
      `) as Array<{
        status: ConnectionStatus;
        qr: string | null;
        connected_at: string | null;
        phone_number: string | null;
        push_name: string | null;
        last_error: string | null;
      }>;
      if (row && row.status === "connected") {
        res.json({
          status: row.status,
          qr: row.qr,
          connectedAt: row.connected_at,
          phoneNumber: row.phone_number,
          pushName: row.push_name,
          lastError: row.last_error,
        });
        return;
      }
    } catch {
      // Fall back to in-memory state.
    }
  }
  res.json({ ...state });
});

router.post("/connect", async (req: Request, res: Response) => {
  const forceRefresh = Boolean((req.body as { refresh?: unknown } | undefined)?.refresh);
  try {
    if (forceRefresh && state.status !== "connected") {
      teardownSocket();
      await clearAuthStorage();
      state.qr = null;
    }

    if (state.status !== "connected") {
      if (state.status === "connecting" && !sock) {
        state.status = "disconnected";
      }
      await startWhatsappSocket();
      await waitForCondition(
        () => Boolean(state.qr) || state.status === "connected" || Boolean(state.lastError),
        12000,
      );
    }
    res.json({ ...state });
  } catch (error) {
    state.status = "disconnected";
    state.lastError = error instanceof Error ? error.message : "Could not start WhatsApp QR session.";
    await persistSessionState();
    res.status(500).json({ error: state.lastError, ...state });
  }
});

router.post("/pair-code", async (req: Request, res: Response) => {
  const rawPhone = typeof (req.body as { phoneNumber?: unknown } | undefined)?.phoneNumber === "string"
    ? (req.body as { phoneNumber: string }).phoneNumber
    : "";
  const digitsOnly = rawPhone.replace(/\D/g, "");
  const normalizedPhone = digitsOnly.length === 10 ? `91${digitsOnly}` : digitsOnly;
  if (normalizedPhone.length < 10 || normalizedPhone.length > 15) {
    res.status(400).json({ error: "Enter a valid WhatsApp number with country code (e.g. 919876543210)." });
    return;
  }

  try {
    if (state.status === "connected") {
      res.json({ pairingCode: null, ...state });
      return;
    }

    teardownSocket();
    await clearAuthStorage();
    state.qr = null;
    await startWhatsappSocket();
    await waitForCondition(
      () => Boolean(state.qr) || state.status === "connected" || Boolean(state.lastError),
      12000,
    );

    if (!sock || sock.authState?.creds?.registered) {
      res.json({ pairingCode: null, ...state });
      return;
    }

    const code = await sock.requestPairingCode(normalizedPhone);
    const formattedCode = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
    res.json({ pairingCode: formattedCode, ...state });
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : "Could not generate pairing code.";
    await persistSessionState();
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

  await clearAuthStorage();
  state.status = "disconnected";
  state.qr = null;
  state.connectedAt = null;
  state.phoneNumber = null;
  state.pushName = null;
  state.lastError = null;
  await persistSessionState();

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

router.get("/templates/:event", async (req: Request, res: Response) => {
  const eventParam = req.params.event;
  const event = Array.isArray(eventParam) ? eventParam[0] ?? "" : eventParam;
  if (!isWhatsappTemplateEvent(event)) {
    res.status(400).json({ error: "Unknown WhatsApp message event." });
    return;
  }
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }
  try {
    await ensureWhatsappTables();
    const sql = getSql();
    const [row] = (await sql`
      SELECT image_url, message, pack_templates, updated_at::text AS updated_at
      FROM whatsapp_event_templates WHERE event = ${event}
    `) as Array<{ image_url: string; message: string; pack_templates?: unknown; updated_at: string }>;
    if (!row && event === "booking") {
      const [legacy] = (await sql`
        SELECT image_url, message, updated_at::text AS updated_at
        FROM whatsapp_templates WHERE id = 1
      `) as Array<{ image_url: string; message: string; updated_at: string }>;
      res.json({ template: { imageUrl: legacy?.image_url ?? "", message: legacy?.message ?? "", packTemplates: [], updatedAt: legacy?.updated_at ?? null } });
      return;
    }
    res.json({ template: { imageUrl: row?.image_url ?? "", message: row?.message ?? "", packTemplates: normalizePackTemplates(row?.pack_templates), updatedAt: row?.updated_at ?? null } });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "Could not load WhatsApp template." });
  }
});

router.put("/templates/:event", async (req: Request, res: Response) => {
  const eventParam = req.params.event;
  const event = Array.isArray(eventParam) ? eventParam[0] ?? "" : eventParam;
  if (!isWhatsappTemplateEvent(event)) {
    res.status(400).json({ error: "Unknown WhatsApp message event." });
    return;
  }
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }
  const body = (req.body ?? {}) as { imageUrl?: unknown; message?: unknown; packTemplates?: unknown };
  const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const rawPackTemplates = Array.isArray(body.packTemplates) ? body.packTemplates : [];
  const packTemplates: WhatsappPackTemplate[] = [];
  for (const entry of rawPackTemplates) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as { packCount?: unknown; imageUrl?: unknown; message?: unknown };
    const packCount = Number(item.packCount);
    const entryImageUrl = typeof item.imageUrl === "string" ? item.imageUrl.trim() : "";
    const entryMessage = typeof item.message === "string" ? item.message.trim() : "";
    if (!Number.isInteger(packCount) || packCount < 1) {
      res.status(400).json({ error: "Each pack entry must have a valid pack count (1 or more)." });
      return;
    }
    if (entryImageUrl && !isValidHttpUrl(entryImageUrl)) {
      res.status(400).json({ error: `Pack ${packCount}: enter a valid http:// or https:// image URL.` });
      return;
    }
    if (!entryImageUrl && !entryMessage) {
      res.status(400).json({ error: `Pack ${packCount}: enter an image link or a message.` });
      return;
    }
    if (entryImageUrl.length > 1000 || entryMessage.length > 4000) {
      res.status(400).json({ error: `Pack ${packCount}: image URL or message is too long.` });
      return;
    }
    packTemplates.push({ packCount, imageUrl: entryImageUrl, message: entryMessage });
  }
  if (imageUrl && !isValidHttpUrl(imageUrl)) {
    res.status(400).json({ error: "Enter a valid http:// or https:// image URL." });
    return;
  }
  if (!imageUrl && !message && packTemplates.length === 0) {
    res.status(400).json({ error: "Enter an image link, a message, or a pack entry to save." });
    return;
  }
  if (imageUrl.length > 1000 || message.length > 4000) {
    res.status(400).json({ error: "Template image URL or message is too long." });
    return;
  }
  try {
    await ensureWhatsappTables();
    const sql = getSql();
    const packTemplatesJson = JSON.stringify(packTemplates);
    const [row] = (await sql`
      INSERT INTO whatsapp_event_templates (event, image_url, message, pack_templates, updated_at)
      VALUES (${event}, ${imageUrl}, ${message}, ${packTemplatesJson}::jsonb, NOW())
      ON CONFLICT (event) DO UPDATE SET
        image_url = EXCLUDED.image_url, message = EXCLUDED.message, pack_templates = EXCLUDED.pack_templates, updated_at = NOW()
      RETURNING image_url, message, pack_templates, updated_at::text AS updated_at
    `) as Array<{ image_url: string; message: string; pack_templates?: unknown; updated_at: string }>;
    res.json({
      template: {
        imageUrl: row.image_url,
        message: row.message,
        packTemplates: normalizePackTemplates(row.pack_templates),
        updatedAt: row.updated_at,
      },
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "Could not save WhatsApp template." });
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
  try {
    if (!(await ensureConnectedForSend())) {
      res.status(400).json({ error: state.lastError || "WhatsApp is not connected. Scan the QR code first." });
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
      await sendMediaOrText(jid, imageUrl, message);
    } catch (firstError) {
      const reconnected = await ensureConnectedForSend(true);
      if (!reconnected) throw firstError;
      await sendMediaOrText(jid, imageUrl, message);
    }
    res.json({ sent: true, jid });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to send WhatsApp message.",
    });
  }
});

interface PendingBookingRow {
  id: number;
  name: string;
  house_name: string;
  address: string;
  mahall: string;
  pack_count: number;
  phone_no: string | null;
  whatsapp_no: string | null;
  payment_status: string | null;
  wa_booking_sent: boolean;
  wa_receipt_sent: boolean;
}

async function listPendingBookings() {
  await ensureBookingsTable();
  const sql = getSql();
  const rows = (await sql`
    SELECT id, name, house_name, address, mahall, pack_count,
      phone_no, whatsapp_no, payment_status, wa_booking_sent, wa_receipt_sent
    FROM challenge_bookings
    WHERE wa_booking_sent = FALSE
      OR (payment_status = 'paid' AND wa_receipt_sent = FALSE)
    ORDER BY id DESC
  `) as PendingBookingRow[];

  return rows
    .map((row) => {
      const targetPhone = (row.whatsapp_no || row.phone_no || "").trim();
      const jid = toWhatsappJid(targetPhone);
      if (!jid) return null;
      const needsBooking = !row.wa_booking_sent;
      const needsReceipt = row.payment_status === "paid" && !row.wa_receipt_sent;
      if (!needsBooking && !needsReceipt) return null;
      return { row, targetPhone, needsBooking, needsReceipt };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
}

let sendingPendingRunning = false;

router.get("/pending", async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }
  try {
    const pending = await listPendingBookings();
    let pendingBookingCount = 0;
    let pendingReceiptCount = 0;
    const items = pending.map(({ row, targetPhone, needsBooking, needsReceipt }) => {
      if (needsBooking) pendingBookingCount += 1;
      if (needsReceipt) pendingReceiptCount += 1;
      return {
        bookingId: row.id,
        name: row.name,
        phoneNo: targetPhone,
        packCount: Number(row.pack_count),
        needsBooking,
        needsReceipt,
      };
    });
    res.json({
      pendingBookingCount,
      pendingReceiptCount,
      totalPending: pendingBookingCount + pendingReceiptCount,
      sendingPending: sendingPendingRunning,
      items,
    });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Could not scan pending WhatsApp messages.",
    });
  }
});

router.post("/send-pending", async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }
  try {
    if (!(await ensureConnectedForSend())) {
      res.status(400).json({ error: state.lastError || "WhatsApp is not connected. Scan the QR code first." });
      return;
    }

    const pending = await listPendingBookings();
    if (!sendingPendingRunning && pending.length > 0) {
      sendingPendingRunning = true;
      void (async () => {
        const sql = getSql();
        try {
          for (const { row, targetPhone, needsBooking, needsReceipt } of pending) {
            if (!sock || state.status !== "connected") {
              await waitForCondition(
                () => state.status === "connected" || state.status === "disconnected",
                12000,
              );
              if (!sock || state.status !== "connected") break;
            }
            const templateValues = {
              name: row.name,
              houseName: row.house_name,
              address: row.address,
              mahall: row.mahall,
              orderCount: Number(row.pack_count),
            };

            if (needsBooking) {
              try {
                const ok = await sendSavedWhatsappTemplate(targetPhone, "booking", templateValues);
                if (ok) {
                  await sql`UPDATE challenge_bookings SET wa_booking_sent = TRUE WHERE id = ${row.id}`;
                }
              } catch {
                // Keep unsent so it can be retried.
              }
              await new Promise((resolve) => setTimeout(resolve, 350));
            }

            if (needsReceipt) {
              try {
                const ok = await sendSavedWhatsappTemplate(targetPhone, "payment_receipt", templateValues);
                if (ok) {
                  await sql`UPDATE challenge_bookings SET wa_receipt_sent = TRUE WHERE id = ${row.id}`;
                }
              } catch {
                // Keep unsent so it can be retried.
              }
              await new Promise((resolve) => setTimeout(resolve, 350));
            }
          }
        } finally {
          sendingPendingRunning = false;
        }
      })();
    }

    res.json({
      started: true,
      totalScanned: pending.length,
      sendingPending: sendingPendingRunning,
    });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to send pending WhatsApp messages.",
    });
  }
});

export default router;
