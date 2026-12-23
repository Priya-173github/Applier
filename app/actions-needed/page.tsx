import Link from "next/link";
import { all } from "@/lib/db";
import { answerAction, skipAction } from "@/lib/actions";
import AutoRefresh from "@/components/AutoRefresh";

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
      <h1>Action needed</h1>
      <p className="muted small" style={{ marginTop: -8 }}>
        Your answers are saved to the Answer bank and reused for every future application. The job is retried automatically.
      </p>
      {seen.size === 0 && <div className="card muted">Nothing needs you right now.</div>}
      {[...seen.values()].map(({ item, jobs }) => {
        const options: string[] = item.options_json ? JSON.parse(item.options_json) : [];
        return (
          <div key={item.id} className="card" style={{ marginBottom: 12 }}>
            <div className="small muted">
              {item.kind === "question" ? "Question" : item.kind} ·{" "}
              {jobs.filter((j) => j.job_id).map((j, i) => (
                <span key={j.id}>{i > 0 && ", "}<Link href={`/jobs/${j.job_id}`}>{j.title} @ {j.company}</Link></span>
              ))}
            </div>
            <p style={{ fontWeight: 600, margin: "6px 0" }}>{item.question}</p>
            {item.note && <p className="small" style={{ color: "var(--warn)" }}>{item.note}</p>}
            <form action={answerAction}>
              <input type="hidden" name="id" value={item.id} />
              {item.kind !== "question" ? (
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
              {item.kind === "question" && <div className="actions"><button>Save answer</button></div>}
            </form>
            <form action={skipAction} className="actions">
              <input type="hidden" name="id" value={item.id} />
              <button className="secondary" name="skipJob" value="1">Skip this job</button>
            </form>
            {item.screenshot && (
              <details style={{ marginTop: 8 }}><summary className="small muted">Screenshot</summary><img className="shot" src={`/shots/${item.screenshot}`} alt="" /></details>
            )}
          </div>
        );
      })}
    </>
  );
}
