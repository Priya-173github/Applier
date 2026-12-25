import { appliedToday } from "@/lib/db";
import { getProfile, getSettings } from "@/lib/config";
import Icon from "./Icon";

/** Page title on the left; search and the user chip on the right. */
export default function PageHead({ title, sub }: { title: string; sub?: string }) {
  const s = getSettings();
  const p = getProfile();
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
