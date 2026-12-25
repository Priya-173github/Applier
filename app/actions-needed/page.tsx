import Link from "next/link";
import { all } from "@/lib/db";
import Icon from "@/components/Icon";
import { answerAction, skipAction } from "@/lib/actions";
import AutoRefresh from "@/components/AutoRefresh";
import PageHead from "@/components/PageHead";


type Item = {
  id: number; job_id: number | null; kind: string; question: string; field_type: string | null;
  options_json: string | null; note: string | null; screenshot: string | null; created_at: string; title: string | null; company: string | null;
};

export default function ActionsNeeded() {
  const items = all<Item>(
    `SELECT a.*, j.title, j.company FROM action_items a LEFT JOIN jobs j ON j.id = a.job_id
      WHERE a.status = 'open' ORDER BY a.kind = 'login' DESC, a.id`,
  );
  // One card per distinct question; answering it answers every job waiting on it.
  const seen = new Map<string, { item: Item; jobs: Item[] }>();
  for (const it of items) {
    const key = it.kind === "question" ? `q:${it.question.toLowerCase()}` : `i:${it.id}`;
    const g = seen.get(key);
    if (g) g.jobs.push(it);
    else seen.set(key, { item: it, jobs: [it] });
  }

  return (
    <>
      <AutoRefresh seconds={20} />
      <PageHead title="Action needed" sub="Answer once: it's saved and reused, and the job is retried automatically." />
      {seen.size === 0 && <div className="card"><h2 className="hero" style={{ fontSize: 24, margin: 0 }}>Nothing needs you right now.</h2></div>}
      <div className="stack">
      {[...seen.values()].map(({ item, jobs }) => {
        const options: string[] = item.options_json ? JSON.parse(item.options_json) : [];
        return (
          <div key={item.id} className="card">
            <div className="hero-meta"><span>
              {item.kind === "question" ? "Question" : item.kind === "manual" ? "Top company" : item.kind} ·{" "}
              {jobs.filter((j) => j.job_id).map((j, i) => (
                <span key={j.id}>{i > 0 && ", "}<Link href={`/jobs/${j.job_id}`}>{j.title} @ {j.company}</Link></span>
              ))}
            </span><span className={`pill ${item.kind === "login" ? "failed" : "action_needed"}`}>{item.kind === "question" ? (jobs.length > 1 ? `${jobs.length} jobs waiting` : "1 job waiting") : item.kind === "manual" ? "apply yourself" : item.kind}</span></div>
            {item.kind === "manual" ? (
              <p className="quote">{item.question.replace(/\s*Open the job.*$/, "")}{" "}
                {item.question.match(/https?:\S+/) ? <a href={item.question.match(/https?:\S+/)![0]} target="_blank" rel="noreferrer">Open the job ↗</a> : null}</p>
            ) : <p className="quote">“{item.question}”</p>}
            {item.note && <p className="small" style={{ color: "var(--warn)" }}>{item.note}</p>}
            <form action={answerAction}>
              <input type="hidden" name="id" value={item.id} />
              {item.kind === "manual" ? (
                <button><Icon name="send" size={14} /> I applied</button>
              ) : item.kind !== "question" ? (
                <button>Done</button>
              ) : options.length > 0 && item.field_type !== "checkbox" ? (
                <div className="chips">
                  {options.map((o) => (
                    <label key={o}><input type="radio" name="answer" value={o} required /> {o}</label>
                  ))}
                </div>
              ) : item.field_type === "textarea" ? (
                <textarea name="answer" required />
              ) : (
                <input name="answer" required type={item.field_type === "number" ? "number" : "text"} placeholder={options.length ? options.join(" / ") : "Your answer"} />
              )}
              {item.kind === "question" && <div className="actions"><button><Icon name="send" size={14} /> Save answer</button>
                <input type="hidden" name="skipJob" value="1" />
                <button className="secondary" formAction={skipAction} formNoValidate>Skip {jobs.length > 1 ? "these jobs" : "this job"}</button></div>}
            </form>
            {item.kind !== "question" && <form action={skipAction} className="actions">
              <input type="hidden" name="id" value={item.id} />
              <button className="secondary" name="skipJob" value="1">{item.kind === "manual" ? "Not interested" : "Dismiss"}</button>
            </form>}
            {item.screenshot && (
              <details style={{ marginTop: 8 }}><summary className="small muted">Screenshot</summary><img className="shot" src={`/shots/${item.screenshot}`} alt="" /></details>
            )}
          </div>
        );
      })}
      </div>
    </>
  );
}
