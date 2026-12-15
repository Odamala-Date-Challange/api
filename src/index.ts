import "dotenv/config";
import cors from "cors";
import express, { Request, Response } from "express";
import {
  ensureGreetingsTable,
  getSql,
  Greeting,
  isDatabaseConfigured,
} from "./db.js";
import bookingsRouter from "./bookings.js";
import peopleRouter from "./people.js";
import ownersRouter from "./owners.js";
import whatsappRouter, { initWhatsappIfLinked } from "./whatsapp.js";

const app = express();
const port = Number(process.env.PORT ?? 4000);
const allowedOrigins = (process.env.FRONTEND_URL ?? "http://localhost:3000")
  .split(",")
  .map((value) => {
    const candidate = value.trim();
    if (!candidate) return "";

    try {
      // An origin never includes a path or trailing slash. Normalize deployment
      // values such as https://example.vercel.app/ before comparing with Origin.
      return new URL(candidate).origin;
    } catch {
      return candidate.replace(/\/+$/, "");
    }
  })
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // Allow server-to-server and same-origin requests with no Origin header.
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error("Origin is not allowed by CORS"));
    },
  }),
);
app.use(express.json());
app.use("/api/bookings", bookingsRouter);
app.use("/api", peopleRouter);
app.use("/api/owners", ownersRouter);
app.use("/api/whatsapp", whatsappRouter);

async function getBackendStatus() {
  const databaseConfigured = isDatabaseConfigured();
  let databaseStatus: "connected" | "unavailable" | "not_configured" = "not_configured";
  let databaseTime: string | null = null;

  if (databaseConfigured) {
    try {
      const sql = getSql();
      const [row] = (await sql`SELECT NOW()::text AS database_time`) as [{ database_time: string }];
      databaseTime = row?.database_time ?? null;
      databaseStatus = "connected";
    } catch {
      databaseStatus = "unavailable";
    }
  }

  let databaseHost: string | null = null;
  let databaseName: string | null = null;
  if (databaseConfigured) {
    try {
      const databaseUrl = new URL(process.env.DATABASE_URL as string);
      databaseHost = databaseUrl.host;
      databaseName = databaseUrl.pathname.replace(/^\//, "") || null;
    } catch {
      // Keep the connection target hidden if the configured URL is malformed.
    }
  }

  return {
    apiStatus: "online",
    port,
    databaseProvider: "Neon PostgreSQL",
    databaseConfigured,
    databaseStatus,
    databaseHost,
    databaseName,
    databaseTime,
  };
}

app.get("/", (_req: Request, res: Response) => {
  res.type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>API | Challenge Website</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: white; color: #168153; font: 700 24px/1.3 Arial, sans-serif; }
  </style>
</head>
<body><main>API Connected</main></body>
</html>`);
});
app.get("/health", async (_req: Request, res: Response) => {
  res.json({ ok: true, ...(await getBackendStatus()) });
});

app.get("/api/greetings", async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) {
    res.json({
      configured: false,
      dbTime: null,
      greetings: [],
      message:
        "DATABASE_URL is not configured. Add your NeonDB PostgreSQL connection string in backend/.env.",
    });
    return;
  }

  try {
    await ensureGreetingsTable();
    const sql = getSql();

    const [timeRow] = (await sql`SELECT NOW()::text AS db_time`) as [
      { db_time: string },
    ];
    const greetings = (await sql`
      SELECT id, message, author, created_at::text AS created_at
      FROM greetings
      ORDER BY created_at DESC, id DESC
      LIMIT 20
    `) as Greeting[];

    res.json({
      configured: true,
      dbTime: timeRow?.db_time ?? null,
      greetings,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to connect to NeonDB.";
    res.status(500).json({
      configured: true,
      error: message,
      greetings: [],
    });
  }
});

app.post("/api/greetings", async (req: Request, res: Response) => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({
      error:
        "DATABASE_URL is not configured. Add your NeonDB connection string in backend/.env first.",
    });
    return;
  }

  const body = req.body as { message?: unknown; author?: unknown };
  const rawMessage =
    typeof body?.message === "string" ? body.message.trim() : "";
  const rawAuthor =
    typeof body?.author === "string" ? body.author.trim() : "";

  if (!rawMessage) {
    res.status(400).json({ error: "Greeting message is required." });
    return;
  }

  if (rawMessage.length > 200) {
    res
      .status(400)
      .json({ error: "Greeting message must be 200 characters or fewer." });
    return;
  }

  const author = rawAuthor ? rawAuthor.slice(0, 60) : "Anonymous";

  try {
    await ensureGreetingsTable();
    const sql = getSql();

    const [created] = (await sql`
      INSERT INTO greetings (message, author)
      VALUES (${rawMessage}, ${author})
      RETURNING id, message, author, created_at::text AS created_at
    `) as [Greeting];

    res.status(201).json({ greeting: created });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to save greeting.";
    res.status(500).json({ error: message });
  }
});

app.delete("/api/greetings/:id", async (req: Request, res: Response) => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "DATABASE_URL is not configured." });
    return;
  }

  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Valid greeting id is required." });
    return;
  }

  try {
    const sql = getSql();
    await sql`DELETE FROM greetings WHERE id = ${id}`;
    res.json({ deleted: id });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to delete greeting.";
    res.status(500).json({ error: message });
  }
});

app.listen(port, () => {
  console.log(`Backend listening on http://localhost:${port}`);
  void initWhatsappIfLinked();
});
