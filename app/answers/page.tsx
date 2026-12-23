import { all } from "@/lib/db";
import { deleteAnswer, upsertAnswer } from "@/lib/actions";

export default async function Answers({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q = "" } = await searchParams;
  const rows = all<{ id: number; question: string; answer: string; used_count: number }>(
    `SELECT id, question, answer, used_count FROM answers ${q ? "WHERE question LIKE ? OR answer LIKE ?" : ""} ORDER BY id DESC`,
    ...(q ? [`%${q}%`, `%${q}%`] : []),
  );
  return (
    <>
      <h1>Answer bank</h1>
      <p className="muted small" style={{ marginTop: -8 }}>
        Saved answers are used before anything else. Similar wording matches too (e.g. “How many years of React experience?”).
      </p>
      <form action={upsertAnswer} className="card">
        <div className="row">
          <div><label>Question</label><input name="question" required placeholder="How many years of experience do you have with React?" /></div>
          <div><label>Answer</label><input name="answer" required placeholder="3" /></div>
        </div>
        <div className="actions"><button>Add</button></div>
      </form>
      <form style={{ margin: "14px 0" }}><input name="q" defaultValue={q} placeholder="Search answers" /></form>
      {rows.map((r) => (
        <div key={r.id} className="card" style={{ marginBottom: 8 }}>
          <form action={upsertAnswer}>
            <input type="hidden" name="id" value={r.id} />
            <div className="row">
              <div><label>Question</label><input name="question" defaultValue={r.question} /></div>
              <div><label>Answer (used {r.used_count}×)</label><input name="answer" defaultValue={r.answer} /></div>
            </div>
            <div className="actions">
              <button className="secondary">Save</button>
              <button className="danger" formAction={deleteAnswer}>Delete</button>
            </div>
          </form>
        </div>
      ))}
    </>
  );
}
