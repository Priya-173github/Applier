import path from "node:path";
import { getProfile } from "@/lib/config";
import { updateProfile } from "@/lib/actions";

const TEXT: [string, string][] = [
  ["firstName", "First name"], ["lastName", "Last name"], ["email", "Email"], ["phone", "Phone (without country code)"],
  ["phoneCountryCode", "Country code"], ["city", "City"], ["country", "Country"], ["linkedinUrl", "LinkedIn URL"],
  ["githubUrl", "GitHub URL"], ["portfolioUrl", "Portfolio URL"], ["currentTitle", "Current title"], ["currentCompany", "Current company"],
  ["currentCtc", "Current CTC (e.g. 1200000)"], ["expectedCtc", "Expected CTC"], ["workAuthorization", "Work authorization"],
  ["highestEducation", "Highest education"],
];

export default async function ProfilePage({ searchParams }: { searchParams: Promise<{ saved?: string; err?: string }> }) {
  const { saved, err } = await searchParams;
  const p = getProfile() as unknown as Record<string, any>;
  return (
    <>
      <h1>Profile</h1>
      {saved && !err && <div className="card" style={{ borderColor: "var(--ok)", marginBottom: 12 }}>Saved.</div>}
      {err && <div className="card" style={{ borderColor: "var(--bad)", marginBottom: 12 }}>{err}</div>}
      <p className="muted small" style={{ marginTop: -8 }}>
        The agent only states facts from this page, your resume and the Answer bank. Anything else comes to you as Action needed.
      </p>
      <form action={updateProfile}>
        <div className="card">
          <div className="row">
            {TEXT.map(([k, l]) => (
              <div key={k}><label>{l}</label><input name={k} defaultValue={p[k]} /></div>
            ))}
            <div><label>Total experience (years)</label><input name="totalExperienceYears" type="number" step="0.5" defaultValue={p.totalExperienceYears} /></div>
            <div><label>Notice period (days)</label><input name="noticePeriodDays" type="number" defaultValue={p.noticePeriodDays ?? ""} placeholder="e.g. 30" /></div>
            <div><label>Willing to relocate?</label>
              <select name="willingToRelocate" defaultValue={p.willingToRelocate}><option value="">Not set</option><option value="yes">Yes</option><option value="no">No</option></select></div>
          </div>
          <div className="chips" style={{ marginTop: 12 }}>
            <label><input type="checkbox" name="needsSponsorship" defaultChecked={p.needsSponsorship} /> Needs visa sponsorship</label>
          </div>
        </div>
        <div className="card" style={{ marginTop: 12 }}>
          <label>Resume (PDF). {p.resumePath ? `Current: ${path.basename(p.resumePath)}` : "None uploaded yet."}</label>
          <input type="file" name="resume" accept=".pdf,.doc,.docx" />
          <label>Resume text (filled automatically from the PDF when empty; edit freely)</label>
          <textarea name="resumeText" defaultValue={p.resumeText} style={{ minHeight: 220 }} />
          <label>Other facts the agent may use (skills with years, preferences, gender/diversity answers, etc.)</label>
          <textarea name="facts" defaultValue={p.facts} placeholder={"React: 3 years\nNode.js: 4 years\nGender: prefer not to say\nOpen to hybrid in Bengaluru and Pune"} />
        </div>
        <div className="actions"><button>Save profile</button></div>
      </form>
    </>
  );
}
