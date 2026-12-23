import { notFound } from "next/navigation";
import { all, get } from "@/lib/db";
import { setJobStatus } from "@/lib/actions";
import PageHead from "@/components/PageHead";


export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const j = get("SELECT * FROM jobs WHERE id = ?", Number(id));
  if (!j) notFound();
  const score = j.score_json ? JSON.parse(j.score_json) : null;
  const answers: { question: string; answer: string; source: string }[] = j.answers_json ? JSON.parse(j.answers_json) : [];
  const events = all("SELECT * FROM events WHERE job_id = ? ORDER BY id DESC LIMIT 30", j.id);

  return (
    <>
      <PageHead title={j.title || "Job"} sub={`${j.company} · ${j.location} · ${j.platform}`} />
      <div className="stack">
      <div className="card">
        <div className="hero-meta"><span>Status</span><a href={j.url} target="_blank">Open posting ↗</a></div>
        <div style={{ marginTop: 10 }}>
        <span className={`pill ${j.status}`}>{j.status.replace("_", " ")}</span> {j.reason && <span className="muted small">{j.reason}</span>}
        </div>
        {j.applied_at && <div className="small muted" style={{ marginTop: 6 }}>Applied {new Date(j.applied_at + "Z").toLocaleString()}</div>}
        <form action={setJobStatus} className="actions">
          <input type="hidden" name="id" value={j.id} />
          {["queued", "interview", "rejected", "skipped"].map((s) => (
            <button key={s} name="status" value={s} className="secondary">{s === "queued" ? "Retry / queue" : `Mark ${s}`}</button>
          ))}
        </form>
      </div>

      {score && (
        <>
          <div className="card">
            <div className="hero-meta"><span>Match breakdown</span><span className={`pill ${j.score >= 60 ? "good" : ""}`}>{j.score}% match</span></div>
            <h2 className="hero" style={{ fontSize: 24 }}>{score.summary}</h2>
            <div className="grid" style={{ marginTop: 14 }}>
              {["skills", "experience", "location", "seniority"].map((k) => (
                <div key={k} className="tile"><div><div className="l" style={{ textTransform: "capitalize" }}>{k}</div><div className="n">{Math.round(score[k])}</div>
                  <div className="progress" style={{ marginTop: 6, width: 110 }}><div style={{ width: `${Math.round(score[k])}%` }} /></div></div></div>
              ))}
            </div>
            {score.red_flags?.length > 0 && <p className="small" style={{ color: "var(--warn)" }}>⚠ {score.red_flags.join(" · ")}</p>}
          </div>
        </>
      )}

      {answers.length > 0 && (
        <>
          <div className="card"><h3>Answers submitted <small>{answers.length}</small></h3><table><tbody>
            {answers.map((a, i) => (
              <tr key={i}><td>{a.question}</td><td><b>{a.answer}</b></td><td><span className="pill">{a.source.replace("_", " ")}</span></td></tr>
            ))}
          </tbody></table></div>
        </>
      )}

      {j.screenshot && (<div className="card"><h3>Screenshot</h3><img className="shot" src={`/shots/${j.screenshot}`} alt="" /></div>)}

      <div className="card"><h3>Job description</h3><pre>{j.description}</pre></div>

      {events.length > 0 && (
        <>
          <div className="card"><h3>History</h3><div className="log">
            {events.map((e) => (<div key={e.id} className={e.level}><time style={{ width: 150 }}>{new Date(e.created_at + "Z").toLocaleString()}</time><span>{e.message}</span></div>))}
          </div></div>
        </>
      )}
      </div>
    </>
  );
}
