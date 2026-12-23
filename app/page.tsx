import Link from "next/link";
import { all, appliedToday, get } from "@/lib/db";
import { getSettings, getWorkerStatus } from "@/lib/config";
import { setPaused } from "@/lib/actions";
import AutoRefresh from "@/components/AutoRefresh";

const count = (where: string) => get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE ${where}`)?.n ?? 0;

export default function Today() {
  const s = getSettings();
  const w = getWorkerStatus();
  const done = appliedToday();
  const pct = Math.min(100, Math.round((done / s.dailyTarget) * 100));
  const alive = w && Date.now() - new Date(w.heartbeat).getTime() < 3 * 60_000;
  const openActions = get<{ n: number }>("SELECT COUNT(*) n FROM action_items WHERE status='open'")?.n ?? 0;
  const events = all<{ id: number; job_id: number | null; level: string; message: string; created_at: string }>(
    "SELECT * FROM events ORDER BY id DESC LIMIT 40",
  );
  const recent = all<{ id: number; title: string; company: string; score: number; applied_at: string }>(
    "SELECT id, title, company, score, applied_at FROM jobs WHERE status='applied' ORDER BY applied_at DESC LIMIT 8",
  );

  return (
    <>
      <AutoRefresh seconds={10} />
      <h1>Today</h1>
      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div>
            <div className="stat"><span className="n">{done}</span> <span className="muted">/ {s.dailyTarget} applied today</span></div>
            <div className="small muted">
              Agent: <b style={{ color: alive ? "var(--ok)" : "var(--bad)" }}>{alive ? w!.state : "offline"}</b>
              {alive && w!.detail ? ` · ${w!.detail}` : !alive ? " · start it with npm run worker" : ""}
            </div>
          </div>
          <form action={setPaused.bind(null, !s.paused)}>
            <button className={s.paused ? "" : "secondary"}>{s.paused ? "▶ Start applying" : "⏸ Pause"}</button>
          </form>
        </div>
        <div className="bar"><div style={{ width: `${pct}%` }} /></div>
      </div>

      <h2>Pipeline</h2>
      <div className="grid">
        {[
          ["Queued", count("status='queued'"), "queued"],
          ["Applied (all time)", count("status='applied'"), "applied"],
          ["Action needed", openActions, null],
          ["Failed", count("status='failed'"), "failed"],
          ["Interview", count("status='interview'"), "interview"],
          ["Rejected", count("status='rejected'"), "rejected"],
          ["Skipped", count("status='skipped'"), "skipped"],
        ].map(([label, n, st]) => (
          <Link key={String(label)} href={st ? `/jobs?status=${st}` : "/actions-needed"} className="card stat" style={{ color: "inherit" }}>
            <div className="n">{n}</div>
            <div className="l">{label}</div>
          </Link>
        ))}
      </div>

      <h2>Latest applications</h2>
      <div className="card">
        {recent.length === 0 ? <span className="muted">None yet.</span> : (
          <table><tbody>
            {recent.map((j) => (
              <tr key={j.id}>
                <td><Link href={`/jobs/${j.id}`}>{j.title}</Link><div className="small muted">{j.company}</div></td>
                <td>{j.score}%</td>
                <td className="small muted">{new Date(j.applied_at + "Z").toLocaleString()}</td>
              </tr>
            ))}
          </tbody></table>
        )}
      </div>

      <h2>Activity</h2>
      <div className="card log">
        {events.map((e) => (
          <div key={e.id} className={e.level}>
            <span className="muted">{new Date(e.created_at + "Z").toLocaleTimeString()}</span>{" "}
            {e.job_id ? <Link href={`/jobs/${e.job_id}`}>#{e.job_id}</Link> : null} {e.message}
          </div>
        ))}
      </div>
    </>
  );
}
