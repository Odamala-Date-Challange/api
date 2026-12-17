import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { ensurePeopleTables, getSql, isDatabaseConfigured } from "./db.js";

const router = Router();
const tokenLifetimeSeconds = 60 * 60 * 24 * 30;
type OwnerToken = { username: string; admin: boolean; expires: number };

function tokenSecret() {
  const secret = process.env.SESSION_SECRET || process.env.DATABASE_URL;
  if (!secret) throw new Error("SESSION_SECRET is not configured.");
  return secret;
}

function sign(payload: string) {
  return createHmac("sha256", tokenSecret()).update(payload).digest("base64url");
}

function issueToken(username: string, admin: boolean) {
  const payload = Buffer.from(JSON.stringify({ username, admin, expires: Math.floor(Date.now() / 1000) + tokenLifetimeSeconds } satisfies OwnerToken)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function authenticateOwner(req: Request, res: Response, next: NextFunction) {
  try {
    const header = req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const [payload, signature] = token.split(".");
    if (!payload || !signature) return void res.status(401).json({ error: "Sign in again to manage owner accounts." });
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return void res.status(401).json({ error: "Your session is invalid. Sign in again." });
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as OwnerToken;
    if (!decoded.username || decoded.expires < Math.floor(Date.now() / 1000)) return void res.status(401).json({ error: "Your session expired. Sign in again." });
    res.locals.ownerToken = decoded as OwnerToken;
    next();
  } catch {
    res.status(401).json({ error: "Your session is invalid. Sign in again." });
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const identity = res.locals.ownerToken as OwnerToken | undefined;
  if (!identity?.admin) return void res.status(403).json({ error: "Only the administrator can manage owner accounts." });
  next();
}

function savePassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function matchesPassword(password: string, stored: string) {
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function databaseError(res: Response, error: unknown, fallback: string) {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
  if (code === "23505") return void res.status(409).json({ error: "That username is already in use." });
  res.status(500).json({ error: error instanceof Error ? error.message : fallback });
}

router.post("/login", async (req: Request, res: Response) => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!username || !password) return void res.status(400).json({ error: "Username and password are required." });

  const adminUsername = (process.env.ADMIN_USERNAME ?? "aslan").trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD ?? "340340";
  if (username.toLowerCase() === adminUsername && password === adminPassword) {
    try { return res.json({ username: adminUsername, accessToken: issueToken(adminUsername, true), isAdmin: true }); }
    catch { return void res.status(503).json({ error: "Account sessions are not configured on the backend." }); }
  }
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const [owner] = await getSql()`SELECT id, username, password_hash FROM challenge_owners WHERE username = ${username.toLowerCase()} LIMIT 1` as Array<{ id: number; username: string; password_hash: string }>;
    if (!owner || !matchesPassword(password, owner.password_hash)) return void res.status(401).json({ error: "Invalid username or password." });
    res.json({ username: owner.username, accessToken: issueToken(owner.username, false), isAdmin: false });
  } catch (error) { databaseError(res, error, "Could not sign in."); }
});

router.get("/", authenticateOwner, async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const owners = await getSql()`SELECT id, username, created_at::text AS "createdAt" FROM challenge_owners ORDER BY created_at DESC, id DESC`;
    res.json({ owners });
  } catch (error) { databaseError(res, error, "Could not load owner accounts."); }
});

router.post("/", authenticateOwner, requireAdmin, async (req: Request, res: Response) => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(username)) return void res.status(400).json({ error: "Username must be 3–40 characters and use letters, numbers, dots, underscores, or hyphens." });
  if (password.length < 8 || password.length > 128) return void res.status(400).json({ error: "Password must be at least 8 characters." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const [owner] = await getSql()`INSERT INTO challenge_owners (username, password_hash) VALUES (${username}, ${savePassword(password)}) RETURNING id, username, created_at::text AS "createdAt"`;
    res.status(201).json({ owner });
  } catch (error) { databaseError(res, error, "Could not create the owner account."); }
});

router.delete("/:id", authenticateOwner, requireAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return void res.status(400).json({ error: "A valid owner id is required." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const rows = await getSql()`DELETE FROM challenge_owners WHERE id = ${id} RETURNING id`;
    if (!rows.length) return void res.status(404).json({ error: "Owner account not found." });
    res.json({ deleted: id });
  } catch (error) { databaseError(res, error, "Could not remove the owner account."); }
});

export default router;
