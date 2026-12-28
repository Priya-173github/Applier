import { getSettings } from "@/lib/config";
import { updateSettings } from "@/lib/actions";
import { modelFor, provider } from "@/lib/llm";
import PageHead from "@/components/PageHead";


export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ saved?: string }> }) {
  const { saved } = await searchParams;
  const s = getSettings();
  const searches = s.searches.map((x) => [x.keywords, x.location, x.remoteOnly ? "remote" : ""].filter((v, i) => v || i < 2).join(" | ")).join("\n");
  return (
    <>
      <PageHead title="Settings" sub="Daily target, what to search for, and how fast to go." />
      {saved && <div className="banner ok">Saved. The agent picks this up within a few seconds.</div>}
      <form action={updateSettings}>
        <div className="card">
          <h3>Daily target</h3>
          <div className="row">
            <div><label>Applications per day (total of the ticked sites below)</label><input readOnly value={s.dailyTarget} /></div>
            <div><label>Minimum match score (%)</label><input name="minScore" type="number" min={0} max={100} defaultValue={s.minScore} /></div>
          </div>
          <label>Apply on</label>
          <div className="chips" style={{ marginBottom: 12 }}>
            {([["linkedin", "LinkedIn"], ["wellfound", "Wellfound"], ["hirist", "Hirist"], ["shine", "Shine"], ["naukri", "Naukri"]] as const).map(([p, name]) => (
              <label key={p}><input type="checkbox" name={`on_${p}`} defaultChecked={(s.enabledPlatforms ?? ["linkedin", "wellfound", "hirist", "shine", "naukri"]).includes(p)} /> {name}</label>
            ))}
          </div>
          <label>Applications per day on each site (unticked sites don't count)</label>
          <div className="row">
            {([["linkedin", "LinkedIn"], ["wellfound", "Wellfound"], ["hirist", "Hirist"], ["shine", "Shine"], ["naukri", "Naukri"]] as const).map(([p, name]) => (
              <div key={p}><label>{name}</label><input name={`target_${p}`} type="number" min={0} max={200} defaultValue={s.siteTargets[p] ?? 0} /></div>
            ))}
          </div>
        </div>

        <div className="card" style={{ marginTop: 18 }}>
          <h3>Early apply</h3>
          <div className="chips"><label><input type="checkbox" name="earlyEnabled" defaultChecked={s.earlyApply.enabled} /> Prefer fresh jobs with few applicants</label></div>
          <div className="row">
            <div><label>Only jobs posted within (hours)</label><input name="maxPostedHours" type="number" defaultValue={s.earlyApply.maxPostedHours} /></div>
            <div><label>Skip jobs with more applicants than</label><input name="maxApplicants" type="number" defaultValue={s.earlyApply.maxApplicants} /></div>
          </div>
        </div>

        <div className="card" style={{ marginTop: 18 }}>
          <h3>What to search</h3>
          <label>One search per line: keywords | location | remote (optional)</label>
          <textarea name="searches" style={{ minHeight: 260 }} defaultValue={searches} placeholder={"Backend Engineer | Bengaluru\nNode.js Developer | India | remote"} />
          <div className="chips" style={{ marginTop: 10 }}><label><input type="checkbox" name="generalFeeds" defaultChecked={s.generalFeeds} /> Start with LinkedIn's general feeds (Recommended for you, Easy Apply jobs)</label></div>
          <h3 style={{ marginTop: 18 }}>Naukri</h3>
          <div className="row">
            <div><label>Experience filter (Naukri&apos;s experience=N: jobs that accept N years)</label><input name="nkExp" type="number" min={0} max={30} defaultValue={s.naukri?.experience ?? 2} /></div>
          </div>
          <div style={{ marginTop: 10 }}><label>Naukri searches (one per line). Your recommended jobs are always read first.</label><textarea name="nkKeywords" defaultValue={(s.naukri?.keywords ?? []).join("\n")} style={{ minHeight: 140 }} /></div>
          <h3 style={{ marginTop: 18 }}>Shine</h3>
          <div className="row">
            <div><label>Experience filter (Shine&apos;s fexp: 2 = about 1-2 years)</label><input name="shFexp" type="number" min={0} max={10} defaultValue={s.shine?.fexp ?? 2} /></div>
          </div>
          <div style={{ marginTop: 10 }}><label>Shine searches (one per line). Your recommended jobs are always read first.</label><textarea name="shKeywords" defaultValue={(s.shine?.keywords ?? []).join("\n")} style={{ minHeight: 140 }} /></div>
          <h3 style={{ marginTop: 18 }}>Hirist</h3>
          <div className="row">
            <div><label>Experience from (years)</label><input name="hiMinExp" type="number" min={0} defaultValue={s.hirist.minExp} /></div>
            <div><label>to (years)</label><input name="hiMaxExp" type="number" min={0} defaultValue={s.hirist.maxExp} /></div>
          </div>
          <div style={{ marginTop: 10 }}><label>Hirist pages to read (one per line, e.g. jobfeed, k/flutter-jobs, c/full-stack-jobs)</label><textarea name="hiPages" defaultValue={s.hirist.pages.join("\n")} style={{ minHeight: 140 }} /></div>
          <h3 style={{ marginTop: 18 }}>Wellfound filters</h3>
          <div className="row">
            <div><label>Minimum salary (₹ per year)</label><input name="wfMinSalary" type="number" min={0} step={100000} defaultValue={s.wellfound.minSalaryInr} /></div>
            <div><label>Job types (comma separated)</label><input name="wfJobTypes" defaultValue={s.wellfound.jobTypes.join(", ")} /></div>
            <div><label>Minimum company size (employees)</label><input name="wfMinSize" type="number" min={0} defaultValue={s.wellfound.minCompanySize} /></div>
          </div>
          <div className="chips" style={{ marginTop: 10 }}><label><input type="checkbox" name="fastMode" defaultChecked={s.fastMode} /> Fast mode: max 1 s between actions, near-instant typing (LinkedIn is more likely to flag this)</label></div>
          <div className="chips" style={{ marginTop: 10 }}><label><input type="checkbox" name="entryLevelOnly" defaultChecked={s.entryLevelOnly} /> Only Entry level &amp; Associate jobs (LinkedIn experience filter)</label></div>
          <div style={{ marginTop: 10, maxWidth: 360 }}><label>Skip jobs asking for more than (years, 0 = off)</label><input name="maxYearsRequired" type="number" min={0} defaultValue={s.maxYearsRequired} /></div>
          <div className="chips" style={{ marginTop: 10 }}><label><input type="checkbox" name="easyApplyOnly" defaultChecked={s.easyApplyOnly} /> Easy Apply only</label></div>
          <div className="chips" style={{ marginTop: 10 }}><label><input type="checkbox" name="externalApply" defaultChecked={s.externalApply} /> Also apply on company websites (LinkedIn and Naukri jobs whose Apply opens the company&apos;s own site; the agent signs in, or creates an account, on sites that need one)</label></div>
          <div style={{ marginTop: 10, maxWidth: 420 }}><label>Email for new company-site accounts</label>
            <input name="accountEmail" type="email" defaultValue={s.accountEmail} />
            <p className="small muted">Accounts and their passwords are listed under Site accounts.</p></div>
          <div className="row">
            <div><label>Exclude companies (comma or new line)</label><textarea name="excludeCompanies" defaultValue={s.excludeCompanies.join("\n")} /></div>
            <div><label>Exclude titles containing</label><textarea name="excludeTitleKeywords" defaultValue={s.excludeTitleKeywords.join("\n")} /></div>
          </div>
          <div className="row">
            <div><label>Top companies (comma or new line): searched on LinkedIn, applied to first; company-site jobs go to Action needed</label><textarea name="topCompanies" defaultValue={(s.topCompanies ?? []).join("\n")} /></div>
            <div style={{ maxWidth: 260 }}><label>Top companies may be this many points below the minimum match</label><input name="topCompanyBonus" type="number" min={0} max={50} defaultValue={s.topCompanyBonus ?? 10} /></div>
          </div>
        </div>

        <div className="card" style={{ marginTop: 18 }}>
          <h3>Pacing</h3>
          <div className="row">
            <div><label>Delay between applications: min (s)</label><input name="delayMin" type="number" defaultValue={s.delaySeconds.min} /></div>
            <div><label>max (s)</label><input name="delayMax" type="number" defaultValue={s.delaySeconds.max} /></div>
          </div>
          <div className="chips" style={{ marginTop: 10 }}><label><input type="checkbox" name="headless" defaultChecked={s.headless} /> Hide the browser window (headless; more likely to be flagged)</label></div>
        </div>

        <div className="card" style={{ marginTop: 18 }}>
          <h3>Models</h3>
          <p className="small muted">
            Provider: <b>{provider()}</b> (set in .env.local). In use: scoring <b>{modelFor("scoring", s.scoringModel)}</b>, answers{" "}
            <b>{modelFor("answer", s.answerModel)}</b>. A model name for the other provider is ignored.
          </p>
          <div className="row">
            <div><label>Job scoring</label><input name="scoringModel" defaultValue={s.scoringModel} /></div>
            <div><label>Answering questions</label><input name="answerModel" defaultValue={s.answerModel} /></div>
          </div>
        </div>
        <div className="actions"><button>Save settings</button></div>
      </form>
    </>
  );
}
