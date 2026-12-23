import { all } from "@/lib/db";
import { deleteAnswer, upsertAnswer } from "@/lib/actions";
import PageHead from "@/components/PageHead";


export default async function Answers({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q = "" } = await searchParams;
  const rows = all<{ id: number; question: string; answer: string; used_count: number; source: string }>(
    `SELECT id, question, answer, used_count, source FROM answers ${q ? "WHERE question LIKE ? OR answer LIKE ?" : ""} ORDER BY id DESC`,
    ...(q ? [`%${q}%`, `%${q}%`] : []),
  );
  return (
    <>
      <PageHead title="Answer bank" sub={`${rows.length} saved answers, used before anything else. Similar wording matches too. "Written by AI" answers were saved automatically; edit any that are wrong and they become yours.`} />
      <div className="stack">
      <form action={upsertAnswer} className="card">
        <h3>Add an answer</h3>
        <div className="row">
          <div><label>Question</label><input name="question" required placeholder="How many years of experience do you have with React?" /></div>
          <div><label>Answer</label><input name="answer" required placeholder="3" /></div>
        </div>
        <div className="actions"><button>Add</button></div>
      </form>
      <form style={{ maxWidth: 420 }}><input name="q" defaultValue={q} placeholder="Search answers" /></form>
      {rows.map((r) => (
        <div key={r.id} className="card">
          <form action={upsertAnswer}>
            <input type="hidden" name="id" value={r.id} />
            <div className="row">
              <div><label>Question</label><input name="question" defaultValue={r.question} /></div>
              <div>
                <label>
                  Answer (used {r.used_count}×){" "}
                  {r.source === "auto" ? <span className="pill action_needed">Written by AI</span> : null}
                </label>
                <input name="answer" defaultValue={r.answer} />
              </div>
            </div>
            <div className="actions">
              <button className="secondary">Save</button>
              <button className="danger" formAction={deleteAnswer}>Delete</button>
            </div>
          </form>
        </div>
      ))}
      </div>
    </>
  );
}
