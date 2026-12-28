"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import Icon from "./Icon";

const ITEMS = [
  { href: "/", icon: "grid", label: "Today" },
  { href: "/jobs", icon: "briefcase", label: "Jobs" },
  { href: "/analytics", icon: "spark", label: "Analytics" },
  { href: "/actions-needed", icon: "bell", label: "Action needed" },
  { href: "/logs", icon: "logs", label: "Logs" },
  { href: "/answers", icon: "book", label: "Answer bank" },
  { href: "/accounts", icon: "lock", label: "Site accounts" },
  { href: "/profile", icon: "user", label: "Profile" },
];

export default function Sidebar({ openActions }: { openActions: number }) {
  const path = usePathname();
  const active = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));
  return (
    <aside className="rail">
      <Link href="/" className="logo" aria-label="Applier">A</Link>
      <div className="rail-items">
        {ITEMS.map((i) => (
          <Link key={i.href} href={i.href} className={`rail-btn ${active(i.href) ? "on" : ""}`} title={i.label}>
            <Icon name={i.icon} size={20} />
            {i.href === "/actions-needed" && openActions > 0 && <span className="dot">{openActions}</span>}
            <span className="rail-label">{i.label}</span>
          </Link>
        ))}
      </div>
      <Link href="/settings" className={`rail-btn ${active("/settings") ? "on" : ""}`} title="Settings">
        <Icon name="settings" size={20} />
        <span className="rail-label">Settings</span>
      </Link>
    </aside>
  );
}
