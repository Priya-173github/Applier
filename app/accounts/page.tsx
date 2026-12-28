import { all } from "@/lib/db";
import { deleteSiteAccount, updateSiteAccount } from "@/lib/actions";
import { getSettings } from "@/lib/config";
import PageHead from "@/components/PageHead";

const STATUS: Record<string, [string, string]> = {
  active: ["good", "Working"],
  creating: ["queued", "Being created"],
  needs_verification: ["action_needed", "Verify email"],
  exists: ["action_needed", "Already existed: add password"],
  failed: ["failed", "Sign-up failed"],
};

export default async function Accounts() {
  const rows = all<{ id: number; host: string; company: string | null; url: string | null; email: string; password: string; status: string; note: string | null; created_at: string; updated_at: string }>(
    "SELECT * FROM site_accounts ORDER BY updated_at DESC");
  const email = getSettings().accountEmail;
  return (
    <>
      <PageHead title="Site accounts" sub={`Accounts the agent created on company career sites (Workday, Taleo...), with ${email}. Kept only on this computer. Edit a password if you change it on the site.`} />
      <div className="stack">
        {rows.length === 0 && <div className="card"><p className="muted">No accounts yet. When a company site asks you to sign in, the agent creates one here.</p></div>}
        {rows.map((a) => {
          const [cls, label] = STATUS[a.status] ?? ["queued", a.status];
          return (
            <div key={a.id} className="card">
              <div className="hero-meta">
                <span><b>{a.company ?? a.host}</b> · {a.url ? <a href={a.url} target="_blank" rel="noreferrer">{a.host} ↗</a> : a.host}</span>
                <span className={`pill ${cls}`}>{label}</span>
              </div>
              {a.note && <p className="small" style={{ color: "var(--warn)" }}>{a.note}</p>}
              <form action={updateSiteAccount}>
                <input type="hidden" name="id" value={a.id} />
                <div className="row">
                  <div><label>Username / email</label><input name="email" defaultValue={a.email} /></div>
                  <div><label>Password</label><input name="password" type="password" defaultValue={a.password} autoComplete="off" /></div>
                </div>
                <details style={{ marginTop: 6 }}><summary className="small muted">Show password</summary><code style={{ userSelect: "all" }}>{a.password}</code></details>
                <div className="actions">
                  <button className="secondary">Save</button>
                  <button className="secondary" formAction={deleteSiteAccount}>Remove</button>
                </div>
              </form>
              <p className="small muted">Created {a.created_at.slice(0, 16)} · updated {a.updated_at.slice(0, 16)}</p>
            </div>
          );
        })}
      </div>
    </>
  );
}
