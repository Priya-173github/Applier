import { all } from "@/lib/db";

const esc = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** CSV of application attempts: /logs/export?range=today|7d|30d|all&status=... */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const range = url.searchParams.get("range") ?? "all";
  const status = url.searchParams.get("status") ?? "all";
  const time = "COALESCE(applied_at, updated_at)";
  const rangeSql =
    range === "today" ? `date(${time}, 'localtime') = date('now', 'localtime')` :
    range === "7d" ? `${time} >= datetime('now', '-7 days')` :
    range === "30d" ? `${time} >= datetime('now', '-30 days')` : "1 = 1";
  const rows = all(
    `SELECT applied_at, updated_at, platform, title, company, location, score, status, reason, attempts, applicants, url, answers_json
       FROM jobs WHERE (attempts > 0 OR status IN ('applied','failed','action_needed','interview','rejected'))
       AND ${rangeSql} ${status === "all" ? "" : "AND status = ?"} ORDER BY ${time} DESC`,
    ...(status === "all" ? [] : [status]),
  );
  const header = ["applied_at", "last_update", "platform", "title", "company", "location", "match_%", "status", "reason", "attempts", "applicants", "url", "answers"];
  const lines = rows.map((r) => {
    const answers = r.answers_json ? (JSON.parse(r.answers_json) as { question: string; answer: string }[]).map((a) => `${a.question}: ${a.answer}`).join(" | ") : "";
    return [r.applied_at, r.updated_at, r.platform, r.title, r.company, r.location, r.score, r.status, r.reason, r.attempts, r.applicants, r.url, answers].map(esc).join(",");
  });
  return new Response([header.join(","), ...lines].join("\n"), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="applications-${range}-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
}
