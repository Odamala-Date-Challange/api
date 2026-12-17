import { Router, type Request, type Response } from "express";
import { ensurePeopleTables, getSql, isDatabaseConfigured, type ChallengeTypeRow, type StudentRow } from "./db.js";

const router = Router();

function fail(res: Response, error: unknown, fallback: string) {
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : "";
  if (code === "23505") {
    const constraint = error && typeof error === "object" && "constraint" in error
      ? String((error as { constraint: unknown }).constraint)
      : "";
    const message = constraint.includes("challenge_students")
      ? "That admission number is already registered. Check the number or sign in with your existing account."
      : constraint.includes("challenge_types")
        ? "That challenge type name or serial code already exists."
        : "This record conflicts with an existing entry. Check for a duplicate and try again.";
    res.status(409).json({ error: message });
    return;
  }
  res.status(500).json({ error: error instanceof Error ? error.message : fallback });
}

function student(row: StudentRow) {
  return {
    id: Number(row.id), admissionNo: row.admission_no, name: row.name,
    phoneNumber: row.phone_number, studentClass: row.student_class,
    roles: Array.isArray(row.roles) ? row.roles : [], createdAt: row.created_at,
  };
}

function challengeType(row: ChallengeTypeRow) {
  return { id: Number(row.id), name: row.name, serialCode: row.serial_code, createdAt: row.created_at };
}

router.get("/students", async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const rows = await getSql()`SELECT id, admission_no, name, phone_number, student_class, roles, created_at::text AS created_at FROM challenge_students ORDER BY created_at DESC, id DESC` as StudentRow[];
    res.json({ students: rows.map(student) });
  } catch (error) { fail(res, error, "Failed to load students."); }
});

router.post("/students", async (req: Request, res: Response) => {
  const data = req.body as Record<string, unknown>;
  const name = typeof data?.name === "string" ? data.name.trim() : "";
  const admissionNo = typeof data?.admissionNo === "string" ? data.admissionNo.trim() : "";
  const phoneNumber = typeof data?.phoneNumber === "string" ? data.phoneNumber.trim() : "";
  const studentClass = typeof data?.studentClass === "string" ? data.studentClass.trim() : "";
  const roles = Array.isArray(data?.roles) && data.roles.every((role) => typeof role === "string")
    ? [...new Set(data.roles.map((role: string) => role.trim()).filter(Boolean))]
    : [];
  if (!name || !admissionNo || !phoneNumber || !studentClass) return void res.status(400).json({ error: "Name, admission number, phone number, and class are required." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const [row] = await getSql()`INSERT INTO challenge_students (admission_no, name, phone_number, student_class, roles) VALUES (${admissionNo}, ${name}, ${phoneNumber}, ${studentClass}, ${JSON.stringify(roles)}::jsonb) RETURNING id, admission_no, name, phone_number, student_class, roles, created_at::text AS created_at` as StudentRow[];
    res.status(201).json({ student: student(row) });
  } catch (error) { fail(res, error, "Failed to save student."); }
});

router.put("/students/:id/roles", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const roles = req.body?.roles;
  if (!Number.isInteger(id) || id < 1 || !Array.isArray(roles) || !roles.every((role) => typeof role === "string")) return void res.status(400).json({ error: "A valid student and role list are required." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const [row] = await getSql()`UPDATE challenge_students SET roles = ${JSON.stringify([...new Set(roles.map((role: string) => role.trim()).filter(Boolean))])}::jsonb WHERE id = ${id} RETURNING id, admission_no, name, phone_number, student_class, roles, created_at::text AS created_at` as StudentRow[];
    if (!row) return void res.status(404).json({ error: "Student not found." });
    res.json({ student: student(row) });
  } catch (error) { fail(res, error, "Failed to update student roles."); }
});

router.delete("/students/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return void res.status(400).json({ error: "A valid student id is required." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const rows = await getSql()`DELETE FROM challenge_students WHERE id = ${id} RETURNING id`;
    if (!rows.length) return void res.status(404).json({ error: "Student not found." });
    res.json({ deleted: id });
  } catch (error) { fail(res, error, "Failed to delete student."); }
});

router.get("/challenge-types", async (_req: Request, res: Response) => {
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const rows = await getSql()`SELECT id, name, serial_code, created_at::text AS created_at FROM challenge_types ORDER BY created_at DESC, id DESC` as ChallengeTypeRow[];
    res.json({ challengeTypes: rows.map(challengeType) });
  } catch (error) { fail(res, error, "Failed to load challenge types."); }
});

router.post("/challenge-types", async (req: Request, res: Response) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const serialCode = typeof req.body?.serialCode === "string" ? req.body.serialCode.trim() : "";
  if (!name || !serialCode) return void res.status(400).json({ error: "Challenge type name and serial code are required." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const [row] = await getSql()`INSERT INTO challenge_types (name, serial_code) VALUES (${name}, ${serialCode}) RETURNING id, name, serial_code, created_at::text AS created_at` as ChallengeTypeRow[];
    res.status(201).json({ challengeType: challengeType(row) });
  } catch (error) { fail(res, error, "Failed to save challenge type."); }
});

router.delete("/challenge-types/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return void res.status(400).json({ error: "A valid challenge type id is required." });
  if (!isDatabaseConfigured()) return void res.status(503).json({ error: "DATABASE_URL is not configured on the backend." });
  try {
    await ensurePeopleTables();
    const rows = await getSql()`DELETE FROM challenge_types WHERE id = ${id} RETURNING id`;
    if (!rows.length) return void res.status(404).json({ error: "Challenge type not found." });
    res.json({ deleted: id });
  } catch (error) { fail(res, error, "Failed to delete challenge type."); }
});

export default router;
