import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export const DATA_DIR = path.resolve(process.env.APPLIER_DATA_DIR || path.join(process.cwd(), ".data"));
export const SHOTS_DIR = path.join(DATA_DIR, "shots");
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const g = globalThis as unknown as { __applierDb?: DatabaseSync };

function open(): DatabaseSync {
  const db = new DatabaseSync(path.join(DATA_DIR, "applier.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      external_id TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT, company TEXT, location TEXT, description TEXT,
      posted_text TEXT, posted_hours REAL, applicants INTEGER,
      apply_type TEXT,               -- easy | external | unknown
      score INTEGER, score_json TEXT,
      status TEXT NOT NULL DEFAULT 'discovered',
        -- discovered | queued | skipped | applying | applied | action_needed | failed | rejected | interview
      reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      answers_json TEXT,             -- what we submitted
      screenshot TEXT,
      applied_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(platform, external_id)
    );
    CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
    CREATE TABLE IF NOT EXISTS answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question TEXT NOT NULL,
      norm TEXT NOT NULL UNIQUE,
      answer TEXT NOT NULL,
      used_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS action_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER,
      kind TEXT NOT NULL,            -- question | login | captcha | error | manual (apply yourself on the company site) | verify (confirm a new site account's email)
      question TEXT,
      field_type TEXT,               -- text | number | select | radio | checkbox | textarea
      options_json TEXT,
      note TEXT,
      screenshot TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      answer TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS emails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid INTEGER NOT NULL UNIQUE,
      received_at TEXT,
      from_addr TEXT, subject TEXT, snippet TEXT,
      kind TEXT,                     -- confirmation | rejection | interview | assessment | otp | other
      company TEXT, title TEXT,
      job_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER,
      level TEXT NOT NULL DEFAULT 'info',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // Accounts the agent created on company career sites (Settings -> Site accounts). Local only; never logged.
  db.exec(`CREATE TABLE IF NOT EXISTS site_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host TEXT NOT NULL UNIQUE,
    company TEXT, url TEXT,
    email TEXT NOT NULL, password TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'creating',  -- creating | active | needs_verification | exists | failed
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  // Answer bank: who wrote each answer ('user' = you, 'auto' = written by the AI and saved for reuse).
  const cols = (db.prepare("PRAGMA table_info(answers)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("source")) db.exec("ALTER TABLE answers ADD COLUMN source TEXT NOT NULL DEFAULT 'user'");
  // Jobs: hiring signals seen on the posting ("hiring team", "actively reviewing") and a ranking multiplier.
  const jcols = (db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
  if (!jcols.includes("signals")) db.exec("ALTER TABLE jobs ADD COLUMN signals TEXT");
  if (!jcols.includes("priority")) db.exec("ALTER TABLE jobs ADD COLUMN priority REAL NOT NULL DEFAULT 1");
  return db;
}

export const db: DatabaseSync = g.__applierDb ?? (g.__applierDb = open());

export type Row = Record<string, any>;

export function all<T = Row>(sql: string, ...params: any[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function get<T = Row>(sql: string, ...params: any[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function run(sql: string, ...params: any[]) {
  return db.prepare(sql).run(...params);
}

export function kvGet<T>(key: string, fallback: T): T {
  const r = get<{ value: string }>("SELECT value FROM kv WHERE key = ?", key);
  return r ? (JSON.parse(r.value) as T) : fallback;
}
export function kvSet(key: string, value: unknown) {
  run(
    "INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key,
    JSON.stringify(value),
  );
}

export function logEvent(message: string, jobId: number | null = null, level: "info" | "warn" | "error" = "info") {
  run("INSERT INTO events(job_id, level, message) VALUES(?, ?, ?)", jobId, level, message);
  const prefix = level === "info" ? "" : `[${level}] `;
  console.log(`${new Date().toLocaleTimeString()} ${prefix}${jobId ? `#${jobId} ` : ""}${message}`);
}

/** Applications counted against today's target (local date). */
/** "Acme Technologies Pvt. Ltd." -> "acme technologies": compare company names loosely. */
export function companyKey(name: string | null | undefined): string {
  return (name ?? "")
    .toLowerCase()
    .replace(/\s*[•|(].*$/, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\b(private|pvt|limited|ltd|llp|inc|llc|corp|corporation|co|india|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Companies you've applied to today, on any site (from the database, so it survives restarts). */
export function companiesAppliedToday(): Set<string> {
  const rows = all<{ company: string }>(
    "SELECT DISTINCT company FROM jobs WHERE applied_at IS NOT NULL AND date(applied_at, 'localtime') = date('now', 'localtime')",
  );
  return new Set(rows.map((r) => companyKey(r.company)).filter(Boolean));
}

export function appliedToday(platform?: string): number {
  const r = get<{ n: number }>(
    `SELECT COUNT(*) n FROM jobs WHERE applied_at IS NOT NULL
       AND date(applied_at, 'localtime') = date('now', 'localtime')
       ${platform ? "AND platform = ?" : ""}`,
    ...(platform ? [platform] : []),
  );
  return r?.n ?? 0;
}
