import type { Locator, Page } from "playwright";
import { run, logEvent } from "../../lib/db";
import { pause, safeClick, saveHtml, screenshot } from "../browser";
import { fillStep, type ApplyResult, type Unknown } from "../linkedin/easyApply";
import { hiristLoginNeeded, raiseHiristLogin, readHiristJob } from "./discover";

type HJob = { id: number; external_id: string; url: string; title: string; company: string };

const SENT = /applied successfully|application (sent|submitted|successful)|successfully applied|you have applied|thank(s| you) for applying/i;
const NEXT = /^(submit|apply|send|continue|next|save (and|&) (continue|apply)|done)$/i;

async function isApplied(page: Page): Promise<boolean> {
  if (await page.getByText(SENT).first().isVisible().catch(() => false)) return true;
  // Hirist pages have no <main>; the job's own button turns into "Applied".
  return page.getByRole("button", { name: /^applied$/i }).first().isVisible().catch(() => false);
}

/** A visible pop-up with form fields (screening questions), if Hirist shows one. */
async function questionDialog(page: Page): Promise<Locator | null> {
  const d = page
    .locator('[role="dialog"]:visible, dialog[open], [aria-modal="true"]:visible')
    .filter({ has: page.locator("input:visible, textarea:visible, select:visible, [role='radio']") })
    .last();
  return (await d.isVisible().catch(() => false)) ? d : null;
}

export async function applyHirist(page: Page, job: HJob): Promise<ApplyResult> {
  const answers: ApplyResult["answers"] = [];
  const j = await readHiristJob(page, job.url);
  if (j.gone) return { status: "skipped", reason: "Job no longer available", answers };
  if (j.applied) return { status: "skipped", reason: "Already applied", answers };

  const apply = page.getByRole("button", { name: /^(apply|apply now|easy apply)$/i }).first();
  if (!(await apply.isVisible({ timeout: 5000 }).catch(() => false)))
    return { status: "skipped", reason: j.external ? "Applies on company site" : "No Apply button", answers };
  await safeClick(apply);
  await pause(1500, 2500);

  if (await hiristLoginNeeded(page)) {
    await raiseHiristLogin(page);
    return { status: "failed", reason: "Hirist login needed", answers };
  }

  // Screening questions come in a pop-up, sometimes over several steps.
  for (let step = 0; step < 6; step++) {
    if (await isApplied(page)) break;
    const dialog = await questionDialog(page);
    if (!dialog) {
      await pause(600, 1000);
      if (await isApplied(page)) break;
      if (!(await questionDialog(page))) break;
      continue;
    }
    const unknowns: Unknown[] = [];
    await fillStep(page, dialog, job, answers, unknowns);
    if (unknowns.length) {
      const shot = await screenshot(page, `hirist-q-${job.id}`);
      for (const u of unknowns) {
        run(
          "INSERT INTO action_items(job_id, kind, question, field_type, options_json, screenshot) VALUES(?, 'question', ?, ?, ?, ?)",
          job.id, u.question, u.fieldType, JSON.stringify(u.options), shot,
        );
      }
      await page.keyboard.press("Escape").catch(() => {});
      return { status: "action_needed", reason: `${unknowns.length} question(s) need your answer`, answers, screenshot: shot };
    }
    const btn = dialog.getByRole("button", { name: NEXT }).last();
    if (!(await btn.isVisible().catch(() => false))) break;
    await safeClick(btn);
    await pause(1200, 2000);
  }

  let done = false;
  for (let i = 0; i < 12 && !done; i++) {
    done = await isApplied(page);
    if (!done) await pause(400, 600);
  }
  const shot = await screenshot(page, `${done ? "hirist-applied" : "hirist-unsure"}-${job.id}`);
  if (!done) logEvent(`Hirist: no confirmation after Apply; saved page copy ${await saveHtml(page, `hirist-unsure-${job.id}`)}`, job.id, "warn");
  return done
    ? { status: "applied", answers, screenshot: shot }
    : { status: "failed", reason: "Clicked Apply but no confirmation seen", answers, screenshot: shot };
}
