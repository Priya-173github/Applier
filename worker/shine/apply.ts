import type { Locator, Page } from "playwright";
import { run, logEvent } from "../../lib/db";
import { pause, safeClick, saveHtml, screenshot } from "../browser";
import { fillStep, type ApplyResult, type Unknown } from "../linkedin/easyApply";
import { raiseShineLogin, readShineJob, shineLoginUrl } from "./discover";

type SJob = { id: number; external_id: string; url: string; title: string; company: string };

const SENT = /applied successfully|application (sent|submitted|successful)|successfully applied|you have (already )?applied|thank(s| you) for applying|applied to this job|^applied to \S|^applied\s*·/i;
const NEXT = /^(submit|apply|send|continue|next|save (and|&) (continue|apply)|done|proceed)$/i;

async function isApplied(page: Page): Promise<boolean> {
  if (await page.getByText(SENT).first().isVisible().catch(() => false)) return true;
  // Shine's badge after applying: "✓ Applied · just now" (a span, not a button), or class *appliedTime*.
  if (await page.locator("[class*=appliedTime], [class*=success-toast]").first().isVisible().catch(() => false)) return true;
  return page.getByRole("button", { name: /^applied$/i }).or(page.getByRole("link", { name: /^applied$/i })).first().isVisible().catch(() => false);
}

/** A visible pop-up or page section with form fields (screening questions). */
async function questionForm(page: Page): Promise<Locator | null> {
  const d = page
    .locator('[role="dialog"]:visible, dialog[open], [aria-modal="true"]:visible, [class*="modal" i]:visible')
    .filter({ has: page.locator("input:visible, textarea:visible, select:visible") })
    .last();
  return (await d.isVisible().catch(() => false)) ? d : null;
}

export async function applyShine(page: Page, job: SJob): Promise<ApplyResult> {
  const answers: ApplyResult["answers"] = [];
  const j = await readShineJob(page, job.url);
  if (j.gone) return { status: "skipped", reason: "Job no longer available", answers };
  if (j.applied) return { status: "skipped", reason: "Already applied", answers };

  const apply = page.getByRole("button", { name: /^apply( now)?$/i }).or(page.getByRole("link", { name: /^apply( now)?$/i })).first();
  if (!(await apply.isVisible({ timeout: 5000 }).catch(() => false)))
    return { status: "skipped", reason: j.external ? "Applies on company site" : "No Apply button", answers };

  // Some jobs open the company's own site in a new tab: those are skipped.
  const popup = page.context().waitForEvent("page", { timeout: 4000 }).catch(() => null);
  await safeClick(apply);
  await pause(1500, 2500);
  const tab = await popup;
  if (tab && !/shine\.com/.test(tab.url())) {
    await tab.close().catch(() => {});
    return { status: "skipped", reason: "Applies on company site", answers };
  }

  if (shineLoginUrl(page.url())) {
    await raiseShineLogin(page);
    return { status: "failed", reason: "Shine login needed", answers };
  }

  // Screening questions, if any, sometimes over several steps.
  for (let step = 0; step < 6; step++) {
    if (await isApplied(page)) break;
    const form = await questionForm(page);
    if (!form) {
      await pause(600, 1000);
      if (await isApplied(page) || !(await questionForm(page))) break;
      continue;
    }
    const unknowns: Unknown[] = [];
    await fillStep(page, form, job, answers, unknowns);
    if (unknowns.length) {
      const shot = await screenshot(page, `shine-q-${job.id}`);
      for (const u of unknowns) {
        run(
          "INSERT INTO action_items(job_id, kind, question, field_type, options_json, screenshot) VALUES(?, 'question', ?, ?, ?, ?)",
          job.id, u.question, u.fieldType, JSON.stringify(u.options), shot,
        );
      }
      await page.keyboard.press("Escape").catch(() => {});
      return { status: "action_needed", reason: `${unknowns.length} question(s) need your answer`, answers, screenshot: shot };
    }
    const btn = form.getByRole("button", { name: NEXT }).last();
    if (!(await btn.isVisible().catch(() => false))) break;
    await safeClick(btn);
    await pause(1200, 2000);
  }

  let done = false;
  for (let i = 0; i < 12 && !done; i++) {
    done = await isApplied(page);
    if (!done) await pause(400, 600);
  }
  const shot = await screenshot(page, `${done ? "shine-applied" : "shine-unsure"}-${job.id}`);
  if (!done) logEvent(`Shine: no confirmation after Apply; saved page copy ${await saveHtml(page, `shine-unsure-${job.id}`)}`, job.id, "warn");
  return done
    ? { status: "applied", answers, screenshot: shot }
    : { status: "failed", reason: "Clicked Apply but no confirmation seen", answers, screenshot: shot };
}
