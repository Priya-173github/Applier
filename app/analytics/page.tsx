import Link from "next/link";
import { all, get } from "@/lib/db";
import { getSettings } from "@/lib/config";
import PageHead from "@/components/PageHead";

export const dynamic = "force-dynamic";

/* Each site keeps one color everywhere (validated default palette, slots 1-5 in fixed order). */
const SITES = [
  { id: "linkedin", label: "LinkedIn", color: "#257de0" },
  { id: "wellfound", label: "Wellfound", color: "#f47230" },
  { id: "hirist", label: "Hirist", color: "#00b894" },
  { id: "shine", label: "Shine", color: "#f2a600" },
  { id: "naukri", label: "Naukri", color: "#ee7fac" },
] as const;
const SEQ = "#257de0"; // single-hue bars (magnitude)
const RANGES = [7, 14, 30, 90];

/** Group free-text reasons into a few readable buckets. */
function bucket(reason: string | null): string {
  const r = (reason ?? "").trim();
  if (!r) return "No reason recorded";
  if (/^Match \d+% is below/i.test(r)) return "Match below your minimum";
  if (/^Excluded title keyword/i.test(r)) return "Excluded title keyword (senior, staff…)";
  if (/^Asks for \d+\+ years/i.test(r)) return "Asks for more years than you have";
  if (/company today/i.test(r)) return "Already applied to this company today";
  if (/^Company size/i.test(r)) return "Company size outside your range (Wellfound)";
  if (/^Salary up to/i.test(r)) return "Salary too low";
  if (/no (easy )?apply button/i.test(r)) return "No Apply button";
  if (/applies on company site|not easy apply/i.test(r)) return "Applies on the company site";
  if (/already applied/i.test(r)) return "Already applied";
  if (/no longer|expired|not available/i.test(r)) return "Job closed";
  if (/excluded company/i.test(r)) return "Excluded company";
  if (/too many applicants|applicants/i.test(r)) return "Too many applicants";
  if (/posted|days? ago|too old/i.test(r)) return "Posted too long ago";
  if (/didn'?t open the company site/i.test(r)) return "Company site didn't open";
  if (/no confirmation/i.test(r)) return "Submitted, no confirmation seen";
  if (/form did not open|form not found|couldn'?t find/i.test(r)) return "Form didn't open";
  if (/login|log in|sign in/i.test(r)) return "Login needed";
  if (/next\/review\/submit|submit button/i.test(r)) return "Stuck in the form";
  if (/couldn'?t submit/i.test(r)) return "Site couldn't submit";
  if (/target page|closed/i.test(r)) return "Browser closed mid-way";
  if (/net::ERR_|page\.goto|timeout/i.test(r)) return "Page didn't load";
  if (/form error|required|invalid/i.test(r)) return "Form rejected an answer";
  return r.length > 60 ? `${r.slice(0, 57)}…` : r;
}

function groupReasons(rows: { reason: string | null; n: number }[], top = 8) {
  const m = new Map<string, number>();
  for (const r of rows) m.set(bucket(r.reason), (m.get(bucket(r.reason)) ?? 0) + r.n);
  const sorted = [...m.entries()].sort((a, b) => b[1] - a[1]);
  const head = sorted.slice(0, top);
  const rest = sorted.slice(top).reduce((s, [, n]) => s + n, 0);
  if (rest) head.push(["Other", rest]);
  return head;
}

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

function Stat({ label, value, sub }: { label: string; value: string | number; sub?: React.ReactNode }) {
  return (
    <div className="an-stat">
      <div className="an-stat-label">{label}</div>
      <div className="an-stat-value">{value}</div>
      {sub && <div className="an-stat-sub">{sub}</div>}
    </div>
  );
}

/** Horizontal bars, one hue: reasons, funnel stages, companies. Values are always printed (no color-only reading). */
function HBars({ rows, unit = "" }: { rows: [string, number][]; unit?: string }) {
  const max = Math.max(1, ...rows.map(([, n]) => n));
  if (!rows.length) return <p className="muted small">Nothing yet.</p>;
  return (
    <div className="an-hbars" role="table">
      {rows.map(([label, n]) => (
        <div key={label} className="an-hrow" role="row" title={`${label}: ${n}${unit}`}>
          <div className="an-hlabel" role="cell">{label}</div>
          <div className="an-htrack" role="cell"><div className="an-hbar" style={{ width: `${(n / max) * 100}%`, background: SEQ }} /></div>
          <div className="an-hval" role="cell">{n.toLocaleString()}{unit}</div>
        </div>
      ))}
    </div>
  );
}

export default async function Analytics({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const sp = await searchParams;
  const days = RANGES.includes(Number(sp.days)) ? Number(sp.days) : 14;
  const since = `-${days - 1} day`;
  const settings = getSettings();

  // ---- Headline numbers ----
  const n = (sql: string, ...p: unknown[]) => get<{ n: number }>(sql, ...p)?.n ?? 0;
  const appliedTotal = n("SELECT count(*) n FROM jobs WHERE status IN ('applied','interview','rejected') AND applied_at IS NOT NULL");
  const appliedToday = n("SELECT count(*) n FROM jobs WHERE applied_at IS NOT NULL AND date(applied_at,'localtime') = date('now','localtime')");
  const appliedRange = n("SELECT count(*) n FROM jobs WHERE applied_at IS NOT NULL AND date(applied_at,'localtime') >= date('now','localtime',?)", since);
  const target = settings.dailyTarget;
  const interviews = n("SELECT count(*) n FROM emails WHERE kind IN ('interview','assessment') AND date(coalesce(received_at, created_at),'localtime') >= date('now','localtime',?)", since);
  const rejections = n("SELECT count(*) n FROM emails WHERE kind = 'rejection' AND date(coalesce(received_at, created_at),'localtime') >= date('now','localtime',?)", since);
  const openActions = n("SELECT count(*) n FROM action_items WHERE status = 'open'");

  // ---- Applications per day, stacked by site ----
  const perDay = all<{ d: string; platform: string; n: number }>(
    `SELECT date(applied_at,'localtime') d, platform, count(*) n FROM jobs
     WHERE applied_at IS NOT NULL AND date(applied_at,'localtime') >= date('now','localtime',?) GROUP BY 1, 2`, since);
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    dayList.push(d.toLocaleDateString("en-CA")); // YYYY-MM-DD in local time
  }
  const cell = (d: string, p: string) => perDay.find((r) => r.d === d && r.platform === p)?.n ?? 0;
  const dayTotals = dayList.map((d) => SITES.reduce((s, x) => s + cell(d, x.id), 0));
  const dayMax = Math.max(1, target, ...dayTotals);
  const activeSites = SITES.filter((s) => perDay.some((r) => r.platform === s.id));
  const best = Math.max(0, ...dayTotals);
  const avg = Math.round((dayTotals.reduce((a, b) => a + b, 0) / days) * 10) / 10;

  // ---- Per site ----
  const siteRows = all<{ platform: string; found: number; applied: number; skipped: number; failed: number; action: number; waiting: number; avg_score: number | null }>(
    `SELECT platform, count(*) found,
       sum(status IN ('applied','interview','rejected')) applied,
       sum(status = 'skipped') skipped, sum(status = 'failed') failed, sum(status = 'action_needed') action,
       sum(status IN ('discovered','queued','applying')) waiting,
       round(avg(CASE WHEN status IN ('applied','interview','rejected') THEN score END)) avg_score
     FROM jobs WHERE date(created_at,'localtime') >= date('now','localtime',?) GROUP BY platform`, since);
  const siteOf = (id: string) => siteRows.find((r) => r.platform === id);

  // ---- Funnel ----
  const found = n("SELECT count(*) n FROM jobs WHERE date(created_at,'localtime') >= date('now','localtime',?)", since);
  const scored = n("SELECT count(*) n FROM jobs WHERE score IS NOT NULL AND date(created_at,'localtime') >= date('now','localtime',?)", since);
  const passed = n(`SELECT count(*) n FROM jobs WHERE score IS NOT NULL AND (reason IS NULL OR reason NOT LIKE 'Match %') AND status != 'skipped'
                   AND date(created_at,'localtime') >= date('now','localtime',?)`, since);
  const appliedFromRange = n("SELECT count(*) n FROM jobs WHERE status IN ('applied','interview','rejected') AND date(created_at,'localtime') >= date('now','localtime',?)", since);
  const replies = n("SELECT count(*) n FROM emails WHERE kind IN ('interview','assessment','rejection') AND date(coalesce(received_at, created_at),'localtime') >= date('now','localtime',?)", since);

  // ---- Why ----
  const skipped = groupReasons(all<{ reason: string | null; n: number }>(
    "SELECT reason, count(*) n FROM jobs WHERE status = 'skipped' AND date(created_at,'localtime') >= date('now','localtime',?) GROUP BY reason", since));
  const failed = groupReasons(all<{ reason: string | null; n: number }>(
    "SELECT reason, count(*) n FROM jobs WHERE status = 'failed' AND date(updated_at,'localtime') >= date('now','localtime',?) GROUP BY reason", since), 6);

  // ---- Match scores of applied jobs (10-point bins) ----
  const scores = all<{ b: number; n: number }>(
    `SELECT min(9, score / 10) b, count(*) n FROM jobs WHERE status IN ('applied','interview','rejected') AND score IS NOT NULL
     AND date(applied_at,'localtime') >= date('now','localtime',?) GROUP BY 1`, since);
  const bins = Array.from({ length: 10 }, (_, i) => scores.find((s) => s.b === i)?.n ?? 0);
  const binMax = Math.max(1, ...bins);

  // ---- Companies, emails, answers, hours ----
  const companies = all<{ company: string; n: number }>(
    `SELECT company, count(*) n FROM jobs WHERE status IN ('applied','interview','rejected') AND company IS NOT NULL
     AND date(applied_at,'localtime') >= date('now','localtime',?) GROUP BY lower(company) ORDER BY n DESC, company LIMIT 10`, since);
  const emailKinds = all<{ kind: string; n: number }>(
    "SELECT coalesce(kind,'other') kind, count(*) n FROM emails WHERE date(coalesce(received_at, created_at),'localtime') >= date('now','localtime',?) GROUP BY 1 ORDER BY n DESC", since);
  const answerSrc = all<{ source: string; n: number }>("SELECT source, count(*) n FROM answers GROUP BY source");
  const bankUser = answerSrc.find((a) => a.source === "user")?.n ?? 0;
  const bankAuto = answerSrc.find((a) => a.source === "auto")?.n ?? 0;
  const hours = all<{ h: number; n: number }>(
    "SELECT cast(strftime('%H', applied_at, 'localtime') AS integer) h, count(*) n FROM jobs WHERE applied_at IS NOT NULL AND date(applied_at,'localtime') >= date('now','localtime',?) GROUP BY 1", since);
  const hourBins = Array.from({ length: 24 }, (_, h) => hours.find((x) => x.h === h)?.n ?? 0);
  const hourMax = Math.max(1, ...hourBins);
  const accounts = all<{ status: string; n: number }>("SELECT status, count(*) n FROM site_accounts GROUP BY status");

  const KIND_LABEL: Record<string, string> = { confirmation: "Application received", rejection: "Rejection", interview: "Interview invite", assessment: "Assessment / test", otp: "Codes (OTP)", other: "Other" };
  const short = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

  return (
    <>
      <PageHead title="Analytics" sub={`How the agent is doing over the last ${days} days: what it applied to, where jobs drop out, and what comes back.`} />
      <style>{CSS}</style>
      <div className="stack an">
        <div className="an-filters" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <Link key={r} href={`/analytics?days=${r}`} className={`an-chip ${r === days ? "on" : ""}`} aria-current={r === days ? "page" : undefined}>Last {r} days</Link>
          ))}
        </div>

        <div className="an-stats">
          <Stat label="Applied today" value={appliedToday} sub={`of ${target} target (${pct(appliedToday, target)}%)`} />
          <Stat label={`Applied, last ${days} days`} value={appliedRange} sub={`${avg} a day on average · best day ${best}`} />
          <Stat label="Applied, all time" value={appliedTotal} />
          <Stat label="Interviews & tests" value={interviews} sub={`from email, last ${days} days`} />
          <Stat label="Rejections" value={rejections} sub={`from email, last ${days} days`} />
          <Stat label="Waiting for you" value={openActions} sub={<Link href="/actions-needed">Action needed →</Link>} />
        </div>

        <div className="card">
          <h3>Applications per day</h3>
          <p className="small muted">Stacked by site. The dashed line is your daily target ({target}). Hover a bar for the numbers.</p>
          <div className="an-legend">
            {activeSites.map((s) => <span key={s.id}><i style={{ background: s.color }} />{s.label}</span>)}
          </div>
          <div className="an-cols" style={{ ["--cols" as string]: days }}>
            <div className="an-target" style={{ bottom: `${(target / dayMax) * 100}%` }}><span>target {target}</span></div>
            {dayList.map((d, i) => {
              const segs = SITES.map((s) => ({ s, v: cell(d, s.id) })).filter((x) => x.v > 0);
              return (
                <div key={d} className="an-col" title={`${short(d)}: ${dayTotals[i]} applied${segs.length ? "\n" + segs.map((x) => `${x.s.label} ${x.v}`).join("\n") : ""}`}>
                  <div className="an-stack" style={{ height: `${(dayTotals[i] / dayMax) * 100}%` }}>
                    {segs.map((x) => <div key={x.s.id} className="an-seg" style={{ flexGrow: x.v, background: x.s.color }} />)}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="an-xaxis" style={{ ["--cols" as string]: days }}>
            {dayList.map((d, i) => {
              const every = days <= 14 ? 1 : days <= 30 ? 3 : 10;
              const show = i % every === 0 || i === days - 1;
              return <span key={d}>{show ? String(Number(d.slice(8))) : ""}</span>;
            })}
          </div>
          <div className="small muted" style={{ textAlign: "center", marginTop: 2 }}>{short(dayList[0])} – {short(dayList[dayList.length - 1])}</div>
          <details className="an-table"><summary className="small muted">Show as table</summary>
            <table><thead><tr><th>Day</th>{SITES.map((s) => <th key={s.id}>{s.label}</th>)}<th>Total</th></tr></thead>
              <tbody>{dayList.slice().reverse().map((d) => (
                <tr key={d}><td>{short(d)}</td>{SITES.map((s) => <td key={s.id}>{cell(d, s.id) || ""}</td>)}<td><b>{dayTotals[dayList.indexOf(d)]}</b></td></tr>
              ))}</tbody></table>
          </details>
        </div>

        <div className="card">
          <h3>By site</h3>
          <p className="small muted">Jobs found in the last {days} days and what happened to them. &ldquo;Success&rdquo; = applied out of the jobs it tried (applied + failed + sent to you).</p>
          <div className="an-scroll"><table className="an-sites">
            <thead><tr><th>Site</th><th>Found</th><th>Applied</th><th>Skipped</th><th>Failed</th><th>Needs you</th><th>Waiting</th><th>Success</th><th>Avg match</th></tr></thead>
            <tbody>
              {SITES.map((s) => {
                const r = siteOf(s.id);
                if (!r) return null;
                const tried = r.applied + r.failed + r.action;
                return (
                  <tr key={s.id}>
                    <td><i className="an-dot" style={{ background: s.color }} />{s.label}</td>
                    <td>{r.found}</td><td><b>{r.applied}</b></td><td>{r.skipped}</td><td>{r.failed}</td><td>{r.action}</td><td>{r.waiting}</td>
                    <td>{tried ? `${pct(r.applied, tried)}%` : "–"}</td><td>{r.avg_score != null ? `${r.avg_score}%` : "–"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        </div>

        <div className="an-grid">
          <div className="card">
            <h3>From found to applied</h3>
            <p className="small muted">Jobs found in the last {days} days. Replies are emails sorted by the inbox agent.</p>
            <HBars rows={[["Found", found], ["Scored by AI", scored], ["Passed your filters", passed], ["Applied", appliedFromRange], ["Got a reply (interview, test, rejection)", replies]]} />
          </div>
          <div className="card">
            <h3>Match score of applied jobs</h3>
            <p className="small muted">Your minimum is {settings.minScore}%. Hover a bar for the count.</p>
            <div className="an-hist">
              {bins.map((v, i) => (
                <div key={i} className="an-hcol" title={`${i * 10}–${i === 9 ? 100 : i * 10 + 9}%: ${v} applied`}>
                  <div className="an-hfill" style={{ height: `${(v / binMax) * 100}%`, background: SEQ }} />
                </div>
              ))}
            </div>
            <div className="an-hxaxis">{bins.map((_, i) => <span key={i}>{i * 10}</span>)}</div>
          </div>
        </div>

        <div className="an-grid">
          <div className="card">
            <h3>Why jobs were skipped</h3>
            <p className="small muted">Filters doing their job. A big &ldquo;match below minimum&rdquo; bar means the searches bring in many unsuitable jobs.</p>
            <HBars rows={skipped} />
          </div>
          <div className="card">
            <h3>Why applications failed</h3>
            <p className="small muted">These are worth fixing. Each failure keeps a page copy in Logs.</p>
            <HBars rows={failed} />
          </div>
        </div>

        <div className="an-grid">
          <div className="card">
            <h3>Companies applied to most</h3>
            <HBars rows={companies.map((c) => [c.company, c.n] as [string, number])} />
          </div>
          <div className="card">
            <h3>When applications go out</h3>
            <p className="small muted">Applications by hour of day (your time).</p>
            <div className="an-hours">
              {hourBins.map((v, h) => (
                <div key={h} className="an-hcol" title={`${String(h).padStart(2, "0")}:00–${String(h).padStart(2, "0")}:59: ${v} applied`}>
                  <div className="an-hfill" style={{ height: `${(v / hourMax) * 100}%`, background: SEQ }} />
                </div>
              ))}
            </div>
            <div className="an-hxaxis an-hx24">{hourBins.map((_, h) => <span key={h}>{h % 3 === 0 ? h : ""}</span>)}</div>
          </div>
        </div>

        <div className="an-grid">
          <div className="card">
            <h3>Emails back from employers</h3>
            <p className="small muted">Last {days} days, as sorted by the inbox agent.</p>
            <HBars rows={emailKinds.map((e) => [KIND_LABEL[e.kind] ?? e.kind, e.n] as [string, number])} />
          </div>
          <div className="card">
            <h3>Answers &amp; accounts</h3>
            <div className="an-stats an-stats-sm">
              <Stat label="Answers you gave" value={bankUser} />
              <Stat label="Answers the AI saved" value={bankAuto} sub="review in Answer bank" />
              <Stat label="Site accounts" value={accounts.reduce((s, a) => s + a.n, 0)}
                sub={accounts.length ? accounts.map((a) => `${a.n} ${a.status.replace("_", " ")}`).join(" · ") : "none yet"} />
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

const CSS = `
.an-filters { display: flex; gap: 8px; flex-wrap: wrap; }
.an-chip { padding: 6px 14px; border-radius: 999px; background: var(--card); border: 1px solid var(--line); color: var(--text); font-size: 13px; text-decoration: none; }
.an-chip.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.an-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
.an-stats-sm { grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); margin-top: 8px; }
.an-stat { background: var(--card); border-radius: var(--radius-sm); padding: 14px 16px; box-shadow: var(--shadow); }
.an-stats-sm .an-stat { background: var(--inset); box-shadow: none; }
.an-stat-label { font-size: 12px; color: var(--muted); }
.an-stat-value { font-size: 30px; font-weight: 650; line-height: 1.15; margin-top: 4px; font-variant-numeric: tabular-nums; color: var(--text); }
.an-stat-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
.an-legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--text); margin: 8px 0 10px; }
.an-legend i, .an-dot { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
.an-cols { position: relative; height: 200px; display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 6px; align-items: end;
  border-bottom: 1px solid var(--line); background-image: linear-gradient(to top, var(--line) 1px, transparent 1px); background-size: 100% 25%; }
.an-col { height: 100%; display: flex; align-items: flex-end; justify-content: center; cursor: default; }
.an-col:hover { background: var(--inset); border-radius: 6px 6px 0 0; }
.an-stack { width: min(28px, 70%); display: flex; flex-direction: column-reverse; gap: 2px; border-radius: 4px 4px 0 0; overflow: hidden; }
.an-seg { min-height: 2px; }
.an-target { position: absolute; left: 0; right: 0; border-top: 1.5px dashed var(--muted); pointer-events: none; }
.an-target span { position: absolute; right: 0; top: 3px; font-size: 11px; color: var(--muted); background: var(--card); padding: 0 4px; }
.an-xaxis, .an-hxaxis { display: grid; grid-template-columns: repeat(var(--cols, 10), minmax(0, 1fr)); white-space: nowrap; gap: 6px; font-size: 11px; color: var(--muted); text-align: center; margin-top: 6px; }
.an-hxaxis { --cols: 10; }
.an-hx24 { --cols: 24; gap: 2px; }
.an-table { margin-top: 10px; }
.an-table table, .an-sites { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
.an-table th, .an-table td, .an-sites th, .an-sites td { text-align: right; padding: 6px 8px; border-bottom: 1px solid var(--line); }
.an-table th:first-child, .an-table td:first-child, .an-sites th:first-child, .an-sites td:first-child { text-align: left; white-space: nowrap; }
.an-sites th, .an-table th { color: var(--muted); font-weight: 550; font-size: 12px; }
.an-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr)); gap: 16px; }
.an-scroll { overflow-x: auto; }
.an-xaxis span { overflow: visible; }
.an-hbars { display: grid; gap: 8px; margin-top: 10px; }
.an-hrow { display: grid; grid-template-columns: minmax(0, 42%) minmax(0, 1fr) 48px; align-items: center; gap: 10px; font-size: 13px; padding: 2px 0; border-radius: 6px; }
.an-hrow:hover { background: var(--inset); }
.an-hlabel { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.an-htrack { height: 12px; }
.an-hbar { height: 100%; min-width: 2px; border-radius: 0 4px 4px 0; }
.an-hval { text-align: right; font-variant-numeric: tabular-nums; color: var(--text); }
.an-hist, .an-hours { height: 140px; display: grid; grid-template-columns: repeat(10, minmax(0, 1fr)); gap: 6px; align-items: end; margin-top: 12px; border-bottom: 1px solid var(--line); }
.an-hours { grid-template-columns: repeat(24, minmax(0, 1fr)); gap: 2px; }
.an-hcol { height: 100%; display: flex; align-items: flex-end; }
.an-hcol:hover { background: var(--inset); border-radius: 4px 4px 0 0; }
.an-hfill { width: 100%; min-height: 0; border-radius: 4px 4px 0 0; }
`;
