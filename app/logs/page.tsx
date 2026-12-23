import Link from "next/link";
import { all, get } from "@/lib/db";
import PageHead from "@/components/PageHead";
import Icon from "@/components/Icon";
import AutoRefresh from "@/components/AutoRefresh";

type SP = { tab?: string; range?: string; status?: string; level?: string; q?: string; page?: string };

const RANGES: [string, string][] = [["today", "Today"], ["7d", "7 days"], ["30d", "30 days"], ["all", "All time"]];
const APP_STATUSES: [string, string][] = [["all", "All attempts"], ["applied", "Applied"], ["action_needed", "Action needed"], ["failed", "Failed"], ["interview", "Interview"], ["rejected", "Rejected"]];
const LEVELS: [string, string][] = [["all", "All"], ["info", "Info"], ["warn", "Warnings"], ["error", "Errors"]];
const PAGE = 50;

function rangeSql(col: string, range: string) {
  if (range === "today") return `date(${col}, 'localtime') = date('now', 'localtime')`;
  if (range === "7d") return `${col} >= datetime('now', '-7 days')`;
  if (range === "30d") return `${col} >= datetime('now', '-30 days')`;
  return "1 = 1";
}
const fmt = (iso: string | null) =>
  iso ? new Date(iso + "Z").toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "–";

function qs(sp: SP, patch: Partial<SP>) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...sp, ...patch })) if (v && v !== "all" && !(k === "page" && v === "1")) u.set(k, v);
  return `/logs?${u.toString()}`;
}

export default async function Logs({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const tab = sp.tab === "activity" || sp.tab === "inbox" ? sp.tab : "applications";
  const range = sp.range ?? "7d";
  const page = Math.max(1, Number(sp.page) || 1);
  const q = sp.q?.trim() ?? "";

  return (
    <>
      <AutoRefresh seconds={30} />
      <PageHead title="Logs" sub="Every application the agent made, and everything it did." />
      <div className="tabs">
        <Link href={qs({ range }, { tab: "applications" })} className={tab === "applications" ? "on" : ""}>Applications</Link>
        <Link href={qs({ range }, { tab: "activity" })} className={tab === "activity" ? "on" : ""}>Activity log</Link>
        <Link href={qs({ range }, { tab: "inbox" })} className={tab === "inbox" ? "on" : ""}>Inbox</Link>
      </div>
      <div className="toolbar">
        <div className="chips">
          {RANGES.map(([k, l]) => <Link key={k} href={qs(sp, { range: k, page: "1" })} className={range === k ? "on" : ""}>{l}</Link>)}
        </div>
        <form>
          <input type="hidden" name="tab" value={tab} />
          <input type="hidden" name="range" value={range} />
          {sp.status && <input type="hidden" name="status" value={sp.status} />}
          {sp.level && <input type="hidden" name="level" value={sp.level} />}
          <input name="q" defaultValue={q} placeholder={tab === "activity" ? "Search messages" : "Search job, company or answer"} />
        </form>
        <span className="spacer" />
        {tab === "applications" && (
          <a className="btn secondary" href={`/logs/export?range=${range}&status=${sp.status ?? "all"}`}><Icon name="download" size={15} /> Download CSV</a>
        )}
      </div>
      {tab === "applications" ? <Applications sp={sp} range={range} q={q} page={page} /> : tab === "inbox" ? <Inbox sp={sp} range={range} q={q} page={page} /> : <Activity sp={sp} range={range} q={q} page={page} />}
    </>
  );
}

function Applications({ sp, range, q, page }: { sp: SP; range: string; q: string; page: number }) {
  const status = sp.status ?? "all";
  const time = "COALESCE(applied_at, updated_at)";
  const where = [
    "(attempts > 0 OR status IN ('applied','failed','action_needed','interview','rejected'))",
    rangeSql(time, range),
    status === "all" ? "1 = 1" : "status = ?",
    q ? "(title LIKE ? OR company LIKE ? OR answers_json LIKE ?)" : "1 = 1",
  ].join(" AND ");
  const params = [...(status === "all" ? [] : [status]), ...(q ? [`%${q}%`, `%${q}%`, `%${q}%`] : [])];
  const total = get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE ${where}`, ...params)?.n ?? 0;
  const counts = Object.fromEntries(
    all<{ status: string; n: number }>(
      `SELECT status, COUNT(*) n FROM jobs WHERE (attempts > 0 OR status IN ('applied','failed','action_needed','interview','rejected')) AND ${rangeSql(time, range)} GROUP BY status`,
    ).map((r) => [r.status, r.n]),
  );
  const rows = all<{
    id: number; platform: string; title: string; company: string; location: string; url: string; score: number | null; status: string;
    reason: string | null; attempts: number; answers_json: string | null; screenshot: string | null; applied_at: string | null;
    updated_at: string; applicants: number | null; posted_text: string | null;
  }>(`SELECT *, ${time} AS t FROM jobs WHERE ${where} ORDER BY t DESC LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, ...params);
  const ids = rows.map((r) => r.id);
  const events = ids.length
    ? all<{ job_id: number; level: string; message: string; created_at: string }>(
        `SELECT job_id, level, message, created_at FROM events WHERE job_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, ...ids)
    : [];

  return (
    <>
      <div className="grid" style={{ marginBottom: 16 }}>
        {APP_STATUSES.map(([k, l]) => {
          const n = k === "all" ? Object.values(counts).reduce((a, b) => a + b, 0) : counts[k] ?? 0;
          return (
            <Link key={k} href={qs(sp, { status: k, page: "1" })} className="tile" style={status === k ? { borderColor: "var(--accent)", background: "var(--accent-soft)" } : {}}>
              <div><div className="l">{l}</div><div className="n">{n}</div></div>
            </Link>
          );
        })}
      </div>
      <div className="card">
        <div className="app-head"><span>When</span><span>Job</span><span>Match</span><span>Result</span><span>Answers</span><span /></div>
        {rows.length === 0 && <p className="muted" style={{ padding: "16px 10px", margin: 0 }}>No applications in this range yet.</p>}
        {rows.map((r) => {
          const answers: { question: string; answer: string; source: string }[] = r.answers_json ? JSON.parse(r.answers_json) : [];
          const ev = events.filter((e) => e.job_id === r.id).reverse();
          return (
            <details key={r.id} className="app-row">
              <summary>
                <span className="small muted hide-sm2">{fmt(r.applied_at ?? r.updated_at)}</span>
                <span style={{ minWidth: 0 }}>
                  <div className="trunc" style={{ fontWeight: 600 }}>{r.title}</div>
                  <div className="small muted trunc">{r.company} · {r.platform}{r.location ? ` · ${r.location}` : ""}</div>
                </span>
                <span className="hide-sm2">{r.score != null ? <span className={`score ${r.score >= 80 ? "hi" : r.score >= 60 ? "mid" : "lo"}`}>{r.score}%</span> : "–"}</span>
                <span><span className={`pill ${r.status}`}>{r.status.replace("_", " ")}</span></span>
                <span className="small muted hide-sm2">{answers.length} filled</span>
                <Icon name="chevron" size={16} className="chev" />
              </summary>
              <div className="app-body">
                <div>
                  <h4>Answers submitted</h4>
                  {answers.length === 0 ? <p className="small muted" style={{ margin: 0 }}>No form questions were filled (LinkedIn pre-filled everything, or it stopped early).</p> : (
                    <table className="kv"><tbody>
                      {answers.map((a, i) => (
                        <tr key={i}><td>{a.question}</td><td><b>{a.answer}</b></td><td><span className="pill">{a.source.replace("_", " ")}</span></td></tr>
                      ))}
                    </tbody></table>
                  )}
                </div>
                <div>
                  <h4>Details</h4>
                  <ul className="checks" style={{ marginBottom: 12 }}>
                    <li>Result<span className="v">{r.reason ?? (r.status === "applied" ? "Application sent" : r.status)}</span></li>
                    <li>Applied at<span className="v">{fmt(r.applied_at)}</span></li>
                    <li>Attempts<span className="v">{r.attempts}</span></li>
                    <li>Applicants when found<span className="v">{r.applicants ?? "unknown"}</span></li>
                  </ul>
                  <div className="actions" style={{ marginTop: 0, marginBottom: 12 }}>
                    <Link className="btn secondary" href={`/jobs/${r.id}`}>Job details</Link>
                    <a className="btn secondary" href={r.url} target="_blank">Open posting ↗</a>
                    {r.screenshot && <a className="btn secondary" href={`/shots/${r.screenshot}`} target="_blank">Screenshot</a>}
                  </div>
                  <h4>Timeline</h4>
                  <div className="log">
                    {ev.length === 0 && <span className="muted small">No events.</span>}
                    {ev.map((e, i) => (
                      <div key={i} className={e.level}><time style={{ width: 120 }}>{fmt(e.created_at)}</time><span>{e.message}</span></div>
                    ))}
                  </div>
                </div>
              </div>
            </details>
          );
        })}
      </div>
      <Pager sp={sp} page={page} total={total} />
    </>
  );
}

function Activity({ sp, range, q, page }: { sp: SP; range: string; q: string; page: number }) {
  const level = sp.level ?? "all";
  const where = [rangeSql("e.created_at", range), level === "all" ? "1 = 1" : "e.level = ?", q ? "e.message LIKE ?" : "1 = 1"].join(" AND ");
  const params = [...(level === "all" ? [] : [level]), ...(q ? [`%${q}%`] : [])];
  const total = get<{ n: number }>(`SELECT COUNT(*) n FROM events e WHERE ${where}`, ...params)?.n ?? 0;
  const rows = all<{ id: number; job_id: number | null; level: string; message: string; created_at: string; title: string | null; company: string | null }>(
    `SELECT e.*, j.title, j.company FROM events e LEFT JOIN jobs j ON j.id = e.job_id WHERE ${where} ORDER BY e.id DESC LIMIT 100 OFFSET ${(page - 1) * 100}`,
    ...params,
  );
  return (
    <>
      <div className="chips" style={{ marginBottom: 16 }}>
        {LEVELS.map(([k, l]) => <Link key={k} href={qs(sp, { level: k, page: "1" })} className={level === k ? "on" : ""}>{l}</Link>)}
      </div>
      <div className="card">
        <table>
          <thead><tr><th style={{ width: 150 }}>Time</th><th style={{ width: 90 }}>Level</th><th>Message</th><th className="hide-sm">Job</th></tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={4} className="muted">Nothing logged in this range.</td></tr>}
            {rows.map((e) => (
              <tr key={e.id}>
                <td className="small muted">{fmt(e.created_at)}</td>
                <td><span className={`pill ${e.level === "error" ? "failed" : e.level === "warn" ? "action_needed" : ""}`}>{e.level}</span></td>
                <td style={{ fontSize: 13.5 }}>{e.message}</td>
                <td className="small hide-sm">{e.job_id ? <Link href={`/jobs/${e.job_id}`}>{e.title ? `${e.title} · ${e.company}` : `#${e.job_id}`}</Link> : <span className="muted">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager sp={sp} page={page} total={total} size={100} />
    </>
  );
}

const KINDS: [string, string][] = [["all", "All"], ["confirmation", "Confirmations"], ["interview", "Interviews"], ["assessment", "Assessments"], ["rejection", "Rejections"], ["otp", "Codes"], ["other", "Other"]];

function Inbox({ sp, range, q, page }: { sp: SP; range: string; q: string; page: number }) {
  const kind = sp.status ?? "all";
  const lastCheck = get<{ value: string }>("SELECT value FROM kv WHERE key = 'inbox:lastCheck'")?.value;
  const where = [rangeSql("COALESCE(m.received_at, m.created_at)", range), kind === "all" ? "1 = 1" : "m.kind = ?", q ? "(m.subject LIKE ? OR m.company LIKE ? OR m.snippet LIKE ?)" : "1 = 1"].join(" AND ");
  const params = [...(kind === "all" ? [] : [kind]), ...(q ? [`%${q}%`, `%${q}%`, `%${q}%`] : [])];
  const total = get<{ n: number }>(`SELECT COUNT(*) n FROM emails m WHERE ${where}`, ...params)?.n ?? 0;
  const rows = all<{ id: number; received_at: string | null; from_addr: string; subject: string; snippet: string; kind: string; company: string; job_id: number | null; title: string | null }>(
    `SELECT m.*, j.title FROM emails m LEFT JOIN jobs j ON j.id = m.job_id WHERE ${where} ORDER BY COALESCE(m.received_at, m.created_at) DESC LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`,
    ...params,
  );
  const pillFor: Record<string, string> = { confirmation: "applied", interview: "interview", assessment: "queued", rejection: "rejected", otp: "action_needed", other: "" };
  return (
    <>
      <div className="toolbar" style={{ marginBottom: 16 }}>
        <div className="chips">
          {KINDS.map(([k, l]) => <Link key={k} href={qs(sp, { status: k, page: "1" })} className={kind === k ? "on" : ""}>{l}</Link>)}
        </div>
        <span className="spacer" />
        <span className="small muted">{process.env.GMAIL_USER ? `Gmail connected · last checked ${lastCheck ? new Date(lastCheck).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "not yet"}` : "Gmail not connected: add GMAIL_USER and GMAIL_APP_PASSWORD to .env"}</span>
      </div>
      <div className="card">
        <table>
          <thead><tr><th style={{ width: 140 }}>Received</th><th style={{ width: 130 }}>Type</th><th>Email</th><th className="hide-sm">Matched job</th></tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={4} className="muted">No job emails in this range yet.</td></tr>}
            {rows.map((m) => (
              <tr key={m.id}>
                <td className="small muted">{fmt(m.received_at)}</td>
                <td><span className={`pill ${pillFor[m.kind] ?? ""}`}>{m.kind}</span></td>
                <td><div style={{ fontWeight: 600 }}>{m.subject}</div><div className="small muted">{m.snippet}</div></td>
                <td className="small hide-sm">{m.job_id ? <Link href={`/jobs/${m.job_id}`}>{m.title}{m.company ? ` · ${m.company}` : ""}</Link> : <span className="muted">{m.company || "–"}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager sp={sp} page={page} total={total} />
    </>
  );
}

function Pager({ sp, page, total, size = PAGE }: { sp: SP; page: number; total: number; size?: number }) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (pages === 1) return null;
  return (
    <div className="pager">
      {page > 1 && <Link className="btn secondary" href={qs(sp, { page: String(page - 1) })}>← Newer</Link>}
      <span className="muted small" style={{ alignSelf: "center" }}>Page {page} of {pages} · {total} entries</span>
      {page < pages && <Link className="btn secondary" href={qs(sp, { page: String(page + 1) })}>Older →</Link>}
    </div>
  );
}
