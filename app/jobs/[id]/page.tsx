import { notFound } from "next/navigation";
import { all, get } from "@/lib/db";
import { setJobStatus } from "@/lib/actions";

export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const j = get("SELECT * FROM jobs WHERE id = ?", Number(id));
  if (!j) notFound();
  const score = j.score_json ? JSON.parse(j.score_json) : null;
  const answers: { question: string; answer: string; source: string }[] = j.answers_json ? JSON.parse(j.answers_json) : [];
  const events = all("SELECT * FROM events WHERE job_id = ? ORDER BY id DESC LIMIT 30", j.id);

  return (
    <>
      <h1>{j.title}</h1>
      <p className="muted" style={{ marginTop: -10 }}>
        {j.company} · {j.location} · {j.platform} · <a href={j.url} target="_blank">open posting ↗</a>
      </p>
      <div className="card">
        <span className={`pill ${j.status}`}>{j.status.replace("_", " ")}</span> {j.reason && <span className="muted small">{j.reason}</span>}
        {j.applied_at && <div className="small muted">Applied {new Date(j.applied_at + "Z").toLocaleString()}</div>}
        <form action={setJobStatus} className="actions">
          <input type="hidden" name="id" value={j.id} />
          {["queued", "interview", "rejected", "skipped"].map((s) => (
            <button key={s} name="status" value={s} className="secondary">{s === "queued" ? "Retry / queue" : `Mark ${s}`}</button>
          ))}
        </form>
      </div>

      {score && (
        <>
          <h2>Match {j.score}%</h2>
          <div className="card">
            <div className="grid">
              {["skills", "experience", "location", "seniority"].map((k) => (
                <div key={k} className="stat"><div className="n" style={{ fontSize: 20 }}>{Math.round(score[k])}</div><div className="l">{k}</div></div>
              ))}
            </div>
            <p>{score.summary}</p>
            {score.red_flags?.length > 0 && <p className="small" style={{ color: "var(--warn)" }}>⚠ {score.red_flags.join(" · ")}</p>}
          </div>
        </>
      )}

      {answers.length > 0 && (
        <>
          <h2>Answers submitted</h2>
          <div className="card"><table><tbody>
            {answers.map((a, i) => (
              <tr key={i}><td>{a.question}</td><td><b>{a.answer}</b></td><td className="small muted">{a.source}</td></tr>
            ))}
          </tbody></table></div>
        </>
      )}

      {j.screenshot && (<><h2>Screenshot</h2><img className="shot" src={`/shots/${j.screenshot}`} alt="" /></>)}

      <h2>Description</h2>
      <pre>{j.description}</pre>

      {events.length > 0 && (
        <>
          <h2>History</h2>
          <div className="card log">
            {events.map((e) => (<div key={e.id} className={e.level}><span className="muted">{new Date(e.created_at + "Z").toLocaleString()}</span> {e.message}</div>))}
          </div>
        </>
      )}
    </>
  );
}
