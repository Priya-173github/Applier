import type { Locator, Page } from "playwright";
import { getProfile, getSettings } from "../../lib/config";
import { logEvent, run } from "../../lib/db";
import { modelFor, writeCompanyInterest } from "../../lib/llm";
import { pause, safeClick, saveHtml, screenshot, typingDelay } from "../browser";
import { fillStep, type ApplyResult, type Unknown } from "../linkedin/easyApply";
import { readWellfoundJob, wellfoundReady } from "./discover";

type WfJob = { id: number; external_id: string; title: string; company: string; url: string };

const SUBMIT = /^(send application|submit application|submit|apply|send)$/i;
const SENT = /application (sent|submitted)|application to .{1,80} (will be|has been|was) sent|will be sent in a few minutes|you applied|applied successfully|we('ve| have) sent your application/i;
const INTEREST = /interest(s|ed)? you|why (do you want|are you interested|this company|us)|what (excites|draws) you/i;

/** The apply form: a visible dialog holding a text box or submit button, else the page. */
async function findForm(page: Page): Promise<Locator> {
  const dialog = page
    .locator('[role="dialog"]:visible, dialog[open], [aria-modal="true"]:visible')
    .filter({ has: page.locator("textarea, input, button") })
    .last();
  if (await dialog.isVisible().catch(() => false)) return dialog;
  return page.locator("main").first();
}

/** Wellfound's "Record my video intro" offer (shown after applying): close it, never record. */
async function closeVideoOffer(page: Page): Promise<boolean> {
  const offer = page.locator('[role="dialog"]:visible, dialog[open], [aria-modal="true"]:visible').filter({ hasText: /video intro/i }).last();
  if (!(await offer.isVisible().catch(() => false))) return false;
  const later = offer.getByRole("button", { name: /^(maybe later|not now|skip|no thanks)$/i }).or(offer.getByText(/^maybe later$/i)).first();
  if (await later.isVisible().catch(() => false)) await later.click().catch(() => {});
  else {
    const close = offer.getByRole("button", { name: /^(close|dismiss|×|x)$/i }).first();
    if (await close.isVisible().catch(() => false)) await close.click().catch(() => {});
    else await page.keyboard.press("Escape").catch(() => {});
  }
  await pause(400, 800);
  return true;
}

export async function applyWellfound(page: Page, job: WfJob): Promise<ApplyResult> {
  const answers: ApplyResult["answers"] = [];
  const j = await readWellfoundJob(page, job.url);
  if (!(await wellfoundReady(page))) return { status: "failed", reason: "Wellfound login or security check needed", answers };
  if (j.gone) return { status: "skipped", reason: "Job no longer available", answers };
  if (j.applied) return { status: "skipped", reason: "Already applied", answers };

  const applyBtn = page.getByRole("button", { name: /^apply( now)?$/i }).or(page.getByRole("link", { name: /^apply( now)?$/i })).first();
  if (!(await applyBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
    return { status: "skipped", reason: j.external ? "Applies on company site" : "No Apply button", answers };
  }
  await safeClick(applyBtn);
  await pause(1500, 2500);
  if (!(await wellfoundReady(page))) return { status: "failed", reason: "Wellfound login or security check needed", answers };

  const form = await findForm(page);
  const profile = getProfile();

  // "What interests you about working for this company?" - written from the company's own About text.
  const boxes = form.locator("textarea:visible");
  for (let i = 0; i < (await boxes.count()); i++) {
    const box = boxes.nth(i);
    if ((await box.inputValue().catch(() => "x")).trim()) continue;
    const label = await box.evaluate((n) => {
      const e = n as HTMLTextAreaElement;
      const root = e.getRootNode() as Document;
      const byFor = e.id ? (root.querySelector(`label[for="${CSS.escape(e.id)}"]`) as HTMLElement | null)?.innerText : "";
      return (byFor || e.getAttribute("aria-label") || e.placeholder || e.closest("label, div")?.querySelector("label, p, span")?.textContent || "").trim();
    });
    if (!INTEREST.test(label) && (await boxes.count()) > 1) continue; // other text boxes: handled by fillStep below
    const question = label || "What interests you about working for this company?";
    try {
      const text = await writeCompanyInterest({
        model: modelFor("answer", getSettings().answerModel),
        profile,
        job: { title: job.title, company: job.company, description: j.description },
        about: j.about,
        question,
      });
      await box.click();
      await box.fill(text); // long text: paste rather than type
      await box.press("End").catch(() => {});
      await page.keyboard.type(" ", { delay: typingDelay() }).catch(() => {}); // a real keystroke so the form registers the change
      answers.push({ question, answer: text, source: "written for this company" });
    } catch (e) {
      logEvent(`Could not write the "interests you" answer: ${(e as Error).message}`, job.id, "warn");
    }
    await pause(400, 900);
  }

  // Any other questions (text, dropdowns, yes/no) - same logic as LinkedIn.
  const unknowns: Unknown[] = [];
  await fillStep(page, form, job, answers, unknowns);
  if (unknowns.length) {
    const shot = await screenshot(page, `wf-q-${job.id}`);
    for (const u of unknowns) {
      run(
        "INSERT INTO action_items(job_id, kind, question, field_type, options_json, screenshot) VALUES(?, 'question', ?, ?, ?, ?)",
        job.id, u.question, u.fieldType, JSON.stringify(u.options), shot,
      );
    }
    await page.keyboard.press("Escape").catch(() => {});
    return { status: "action_needed", reason: `${unknowns.length} question(s) need your answer`, answers, screenshot: shot };
  }

  const submit = form.getByRole("button", { name: SUBMIT }).last();
  if (!(await submit.isVisible().catch(() => false))) {
    const shot = await screenshot(page, `wf-nobtn-${job.id}`);
    logEvent(`Wellfound: no submit button found; saved page copy ${await saveHtml(page, `wf-nobtn-${job.id}`)}`, job.id, "warn");
    return { status: "failed", reason: "Could not find the Send application button", answers, screenshot: shot };
  }
  await pause(600, 1200);
  await safeClick(submit);

  let done = false;
  for (let i = 0; i < 16 && !done; i++) {
    await pause(400, 600);
    done =
      (await page.getByText(SENT).first().isVisible().catch(() => false)) ||
      // The video-intro offer only appears once the application went through.
      (await page.getByText(/add a .{0,20}video intro|record my video intro/i).first().isVisible().catch(() => false)) ||
      (await page.getByRole("button", { name: /^applied$/i }).first().isVisible().catch(() => false));
  }
  const shot = await screenshot(page, `${done ? "wf-applied" : "wf-unsure"}-${job.id}`);
  // Close the video-intro offer and move on. Never touch "Undo" (it would cancel the application).
  if (done) await closeVideoOffer(page);
  if (!done) {
    const errs = await form.getByText(/required|please (enter|select)|invalid/i).allInnerTexts().catch(() => [] as string[]);
    logEvent(`Wellfound: no confirmation after submit${errs.length ? ` (${errs.slice(0, 2).join(" | ")})` : ""}; saved page copy ${await saveHtml(page, `wf-unsure-${job.id}`)}`, job.id, "warn");
  }
  return done
    ? { status: "applied", answers, screenshot: shot }
    : { status: "failed", reason: "Submitted but no confirmation seen", answers, screenshot: shot };
}
