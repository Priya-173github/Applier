import Link from "next/link";
import { all } from "@/lib/db";
import PageHead from "@/components/PageHead";


const STATUSES = ["all", "queued", "applied", "action_needed", "failed", "interview", "rejected", "skipped", "discovered"];

export default async function Jobs({ searchParams }: { searchParams: Promise<{ status?: string; q?: string }> }) {
  const { status = "all", q = "" } = await searchParams;
  const where: string[] = [];
  const params: string[] = [];
  if (status !== "all") { where.push("status = ?"); params.push(status); }
  if (q) { where.push("(title LIKE ? OR company LIKE ?)"); params.push(`%${q}%`, `%${q}%`); }
  const jobs = all<{ id: number; platform: string; title: string; company: string; score: number | null; status: string; reason: string | null; applicants: number | null; posted_hours: number | null; updated_at: string }>(
    `SELECT id, platform, title, company, score, status, reason, applicants, posted_hours, updated_at FROM jobs
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT 300`,
    ...params,
  );
  return (
    <>
      <PageHead title="Jobs" sub="Everything the agent found, scored and applied to." />
      <div className="chips" style={{ marginBottom: 14 }}>
        {STATUSES.map((s) => (
          <Link key={s} href={`/jobs?status=${s}`} className={s === status ? "on" : ""}>{s.replace("_", " ")}</Link>
        ))}
      </div>
      <form style={{ marginBottom: 14, maxWidth: 420 }}>
        <input type="hidden" name="status" value={status} />
        <input name="q" defaultValue={q} placeholder="Search title or company" />
      </form>
      <div className="card">
        <table>
          <thead><tr><th>Job</th><th>Match</th><th>Status</th><th className="hide-sm">Posted / applicants</th></tr></thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id}>
                <td><Link href={`/jobs/${j.id}`}>{j.title || "(untitled)"}</Link><div className="small muted">{j.company} · {j.platform}</div></td>
                <td>{j.score != null ? <span className={`score ${j.score >= 80 ? "hi" : j.score >= 60 ? "mid" : "lo"}`}>{j.score}%</span> : <span className="muted">–</span>}</td>
                <td><span className={`pill ${j.status}`}>{j.status.replace("_", " ")}</span>{j.reason && <div className="small muted" style={{ marginTop: 4 }}>{j.reason}</div>}</td>
                <td className="small muted hide-sm">
                  {j.posted_hours != null ? `${j.posted_hours < 24 ? Math.round(j.posted_hours) + "h" : Math.round(j.posted_hours / 24) + "d"} ago` : "–"}
                  {" · "}{j.applicants ?? "?"}
                </td>
              </tr>
            ))}
            {jobs.length === 0 && <tr><td colSpan={4} className="muted">No jobs here yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}
