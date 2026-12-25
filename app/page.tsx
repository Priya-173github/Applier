import Link from "next/link";
import { all, appliedToday, get } from "@/lib/db";
import { getPlatformStatus, getProfile, getSettings, getWorkerStatus, type Platform } from "@/lib/config";
import { modelFor, provider } from "@/lib/llm";
import { setPaused, startApplying, stopApplying } from "@/lib/actions";
import { workerPid } from "@/lib/workerProc";
import AutoRefresh from "@/components/AutoRefresh";
import PageHead from "@/components/PageHead";
import Icon from "@/components/Icon";

const n = (sql: string, ...p: unknown[]) => get<{ n: number }>(sql, ...p)?.n ?? 0;
const TODAY = "date(%s, 'localtime') = date('now', 'localtime')";
const today = (col: string) => TODAY.replace("%s", col);
const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso + "Z").getTime()) / 60000);
  return m < 1 ? "now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : new Date(iso + "Z").toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

export default function Today() {
  const s = getSettings();
  const p = getProfile();
  const w = getWorkerStatus();
  const running = !!workerPid();
  const alive = running && !!w;
  const SITES: [Platform, string][] = [["linkedin", "LinkedIn"], ["wellfound", "Wellfound"], ["hirist", "Hirist"], ["shine", "Shine"], ["naukri", "Naukri"]];
  // Applied today / jobs-per-day target for each ticked site.
  const siteNow = SITES.filter(([p]) => (s.enabledPlatforms ?? []).includes(p)).map(([p, label]) => {
    const st = getPlatformStatus(p);
    const fresh = running && !!st && Date.now() - new Date(st.heartbeat).getTime() < 30 * 60_000;
    const status = !running ? "Stopped" : fresh ? st!.detail.replace(new RegExp(`^${label}: `), "") || st!.state : "Starting…";
    return { p, label, status, done: appliedToday(p), target: s.siteTargets[p] ?? 0 };
  });
  const done = appliedToday();
  const left = Math.max(0, s.dailyTarget - done);

  const found = n(`SELECT COUNT(*) n FROM jobs WHERE ${today("created_at")}`);
  const matched = n(`SELECT COUNT(*) n FROM jobs WHERE ${today("created_at")} AND score >= ?`, s.minScore);
  const skipped = n(`SELECT COUNT(*) n FROM jobs WHERE ${today("updated_at")} AND status = 'skipped'`);
  const failed = n(`SELECT COUNT(*) n FROM jobs WHERE ${today("updated_at")} AND status = 'failed'`);
  const queued = n("SELECT COUNT(*) n FROM jobs WHERE status = 'queued'");
  const openActions = n("SELECT COUNT(*) n FROM action_items WHERE status = 'open'");
  const interviews = n("SELECT COUNT(*) n FROM jobs WHERE status = 'interview'");
  const early = n(`SELECT COUNT(*) n FROM jobs WHERE ${today("applied_at")} AND applicants IS NOT NULL AND applicants <= 25`);
  const avg = get<{ a: number | null }>(`SELECT ROUND(AVG(score)) a FROM jobs WHERE ${today("applied_at")}`)?.a;
  const loginIssue = n("SELECT COUNT(*) n FROM action_items WHERE status = 'open' AND kind = 'login'") > 0;

  const firstAction = get<{ id: number; question: string; title: string | null; company: string | null }>(
    `SELECT a.id, a.question, j.title, j.company FROM action_items a LEFT JOIN jobs j ON j.id = a.job_id
      WHERE a.status = 'open' ORDER BY a.kind = 'login' DESC, a.id LIMIT 1`,
  );
  const recent = all<{ id: number; title: string; company: string; applied_at: string }>(
    "SELECT id, title, company, applied_at FROM jobs WHERE status = 'applied' ORDER BY applied_at DESC LIMIT 5",
  );
  const events = all<{ id: number; job_id: number | null; level: string; message: string; created_at: string }>(
    "SELECT * FROM events ORDER BY id DESC LIMIT 14",
  );

  const state = !running ? "Stopped" : s.paused ? "Paused" : !alive ? "Starting" : done >= s.dailyTarget ? "Done for today" : w!.state[0].toUpperCase() + w!.state.slice(1);
  const headline =
    done >= s.dailyTarget ? "Today's target is done." :
    done === 0 ? `Ready to apply to ${s.dailyTarget} jobs today.` :
    `${done} of ${s.dailyTarget} applications sent.`;
  const profileOk = !!(p.firstName && p.email && p.phone && p.resumeText);

  const checks: [boolean, string, string][] = [
    [!loginIssue, "LinkedIn session", loginIssue ? "Log in again" : "Signed in"],
    [profileOk, "Profile and resume", profileOk ? "Complete" : "Missing details"],
    [true, "AI model", `${{ gemini: "Gemini", anthropic: "Claude API", "claude-code": "Claude (subscription)" }[provider()]} · ${modelFor("answer", s.answerModel).replace(/^(gemini|claude)-/, "")}`],
    [s.searches.length > 0, "Searches", `${s.searches.length} active`],
    [true, "Minimum match", `${s.minScore}%`],
  ];

  return (
    <>
      <AutoRefresh seconds={10} />
      <PageHead title="Today" sub="Your applications, and what the agent is doing right now." />
      <div className="cols">
        <div className="stack">
          <section className="card">
            <div className="hero-meta">
              <span className="who"><span className="orb" style={{ width: 14, height: 14 }} /><b>Agent</b> · checked {found} jobs today across {s.searches.length} searches</span>
              <span className={`pill ${state === "Paused" || state === "Stopped" ? "" : "good"}`}>{state}</span>
            </div>
            <h2 className="hero">{headline}</h2>
            <p className="hero-sub">
              {left > 0 ? <><b>{left}</b> to go · </> : null}
              <b>{queued}</b> jobs waiting in the queue above {s.minScore}% match.
            </p>
            <ul className="lines inset" style={{ marginBottom: 14 }}>
              {siteNow.map((x) => (
                <li key={x.p}><span className="lbl"><b>{x.label}</b><small>{x.status}</small></span><span className={`val ${x.done >= x.target ? "pos" : ""}`}>{x.done}/{x.target}</span></li>
              ))}
            </ul>
            <div className="progress" style={{ marginBottom: 18 }}><div style={{ width: `${Math.min(100, (done / s.dailyTarget) * 100)}%` }} /></div>

            <ul className="lines inset">
              <li><span className="ic"><Icon name="search" size={15} /></span><span className="lbl">Jobs found today</span><span className="val">{found}</span></li>
              <li><span className="ic"><Icon name="target" size={15} /></span><span className="lbl">Good matches<small>{s.minScore}%+</small></span><span className="val pos">{matched ? `+${matched}` : 0}</span></li>
              <li><span className="ic"><Icon name="skip" size={15} /></span><span className="lbl">Skipped<small>low match, too many applicants, excluded</small></span><span className="val neg">{skipped ? `−${skipped}` : 0}</span></li>
              <li><span className="ic"><Icon name="alert" size={15} /></span><span className="lbl">Waiting for you</span><span className="val warnc">{openActions}</span></li>
              <li><span className="ic"><Icon name="x" size={15} /></span><span className="lbl">Failed today</span><span className="val">{failed}</span></li>
              <li className="total"><span className="ic"><Icon name="send" size={15} /></span><span className="lbl"><b>Applied today</b></span><span className="val">{done}</span></li>
            </ul>

            <div className="grid" style={{ marginTop: 16 }}>
              <div className="tile"><span className="ic"><Icon name="star" size={17} /></span><div><div className="l">Average match today</div><div className="n">{avg != null ? `${avg}%` : "–"}</div></div></div>
              <Link href="/jobs?status=interview" className="tile"><span className="ic blue"><Icon name="briefcase" size={17} /></span><div><div className="l">Interviews</div><div className="n">{interviews}</div></div></Link>
              <div className="tile"><span className="ic amber"><Icon name="clock" size={17} /></span><div><div className="l">Early applications</div><div className="n">{early} today</div></div></div>
            </div>

            <div className="actions">
              {!running || s.paused ? (
                <form action={startApplying}><button><Icon name="play" size={13} /> Start applying</button></form>
              ) : (
                <form action={setPaused.bind(null, true)}><button><Icon name="pause" size={13} /> Pause</button></form>
              )}
              {running ? <form action={stopApplying}><button className="secondary">Stop worker</button></form> : null}
              <Link href="/actions-needed" className="btn secondary">Answer questions{openActions ? ` (${openActions})` : ""}</Link>
              <Link href="/settings" className="btn secondary" style={{ border: 0 }}>Adjust settings</Link>
            </div>
          </section>

          <div className="chips">
            <Link href="/jobs?status=applied">Applied jobs</Link>
            <Link href="/jobs?status=queued">What's in the queue?</Link>
            <Link href="/jobs?status=failed">Why did some fail?</Link>
            <Link href="/jobs?status=skipped">What was skipped?</Link>
          </div>

          <section className="card">
            <h3>Activity <Link href="/logs?tab=activity" className="small" style={{ fontWeight: 500 }}>View all logs →</Link></h3>
            <div className="log">
              {events.length === 0 && <span className="muted">No activity yet. Start the worker with npm run worker.</span>}
              {events.map((e) => (
                <div key={e.id} className={e.level}>
                  <time>{new Date(e.created_at + "Z").toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
                  <span>{e.job_id ? <Link href={`/jobs/${e.job_id}`}>#{e.job_id}</Link> : null} {e.message}</span>
                </div>
              ))}
            </div>
          </section>
        </div>

        <aside className="stack">
          <section className="card">
            <h3>What the agent checked <small>{alive ? `as of ${new Date(w!.heartbeat).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "agent offline"}</small></h3>
            <ul className="checks">
              {checks.map(([ok, label, value]) => (
                <li key={label}><Icon name={ok ? "check" : "x"} size={16} className={ok ? "ok" : "no"} />{label}<span className="v">{value}</span></li>
              ))}
            </ul>
            <div className="note"><b>How it answers</b>Saved answers first, then your profile, then AI using only facts from your resume. Anything uncertain comes to you.</div>
            <div className="fine"><Icon name="lock" size={13} />Runs on your Mac. Never pays, accepts offers or messages recruiters.</div>
          </section>

          <section className="card">
            {firstAction ? (
              <>
                <div className="hero-meta"><span className="who"><span className="avatar" style={{ width: 36, height: 36 }}><Icon name="bell" size={16} /></span>
                  <span><b style={{ color: "var(--text)" }}>Needs your answer</b><br />{firstAction.title ? `${firstAction.title} · ${firstAction.company}` : "Agent"}</span></span></div>
                <p className="quote">“{firstAction.question}”</p>
                <Link href="/actions-needed" className="btn secondary"><Icon name="send" size={14} /> Answer {openActions > 1 ? `${openActions} questions` : "now"}</Link>
              </>
            ) : (
              <>
                <h3>Nothing needs you</h3>
                <p className="muted small" style={{ margin: 0 }}>When a form asks something the agent can't answer, it shows up here. Your answer is saved and reused.</p>
              </>
            )}
          </section>

          <section className="card">
            <h3>Recent applications</h3>
            {recent.length === 0 ? <p className="muted small" style={{ margin: 0 }}>None yet.</p> : (
              <ul className="plain">
                {recent.map((j) => (
                  <li key={j.id}><Link href={`/jobs/${j.id}`}>{j.title} · <span className="muted" style={{ fontSize: "inherit" }}>{j.company}</span></Link><span>{ago(j.applied_at)}</span></li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}
