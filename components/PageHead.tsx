import { appliedToday } from "@/lib/db";
import { getProfile, getSettings, getWorkerStatus } from "@/lib/config";
import { setPaused } from "@/lib/actions";
import Icon from "./Icon";

/** Page title on the left; search, agent control and the user chip on the right. */
export default function PageHead({ title, sub }: { title: string; sub?: string }) {
  const s = getSettings();
  const p = getProfile();
  const w = getWorkerStatus();
  const alive = !!w && Date.now() - new Date(w.heartbeat).getTime() < 3 * 60_000;
  const initials = `${p.firstName[0] ?? ""}${p.lastName[0] ?? ""}`.toUpperCase() || "?";
  return (
    <header className="topbar">
      <div className="title">
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      <div className="top-actions">
        <form action="/jobs" className="search">
          <Icon name="search" size={16} />
          <input name="q" placeholder="Search jobs" aria-label="Search jobs" />
          <kbd>⏎</kbd>
        </form>
        <form action={setPaused.bind(null, !s.paused)}>
          <button className={`agent-btn ${s.paused ? "" : "running"}`} title={alive ? `Agent: ${w!.state}` : "Agent offline: run npm run worker"}>
            <span className={`orb ${alive && !s.paused ? "live" : ""}`} />
            {s.paused ? "Start applying" : "Pause agent"}
            <Icon name={s.paused ? "play" : "pause"} size={14} />
          </button>
        </form>
        <div className="me">
          <span className="avatar">{initials}</span>
          <span className="me-text">
            <b>{p.firstName ? `${p.firstName} ${p.lastName}` : "Set up profile"}</b>
            <small>{appliedToday()} of {s.dailyTarget} applied today</small>
          </span>
        </div>
      </div>
    </header>
  );
}
