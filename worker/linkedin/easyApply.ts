import fs from "node:fs";
import type { Locator, Page } from "playwright";
import { resolveAnswer } from "../../lib/answers";
import { getProfile, getSettings } from "../../lib/config";
import { applyExternal } from "../external/apply";
import { get, logEvent, run } from "../../lib/db";
import { pause, safeClick, saveHtml, screenshot, typingDelay } from "../browser";
import { ensureLoggedIn } from "./session";

export interface ApplyResult {
  status: "applied" | "action_needed" | "failed" | "skipped" | "limit_reached";
  reason?: string;
  answers: { question: string; answer: string; source: string }[];
  screenshot?: string;
}

export interface Unknown {
  question: string;
  fieldType: string;
  options: string[];
}

export type Job = { id: number; external_id: string; title: string; company: string };

const clean = (s: string) => {
  // LinkedIn renders labels twice (visible + screen-reader). Keep the first line, drop the "*".
  const first = s.split("\n").map((x) => x.trim()).filter(Boolean)[0] ?? "";
  return first.replace(/\*$/, "").trim();
};

/** Label text for an input/select inside the Easy Apply modal. */
async function labelOf(el: Locator): Promise<{ label: string; required: boolean }> {
  return el.evaluate((node) => {
    const e = node as HTMLInputElement;
    if (e.closest("header, nav, [role='search'], [role='banner'], #global-nav")) return { label: "", required: false };
    let label = "";
    const root = e.getRootNode() as Document | ShadowRoot;
    if (e.id) label = (root.querySelector(`label[for="${CSS.escape(e.id)}"]`) as HTMLElement | null)?.innerText ?? "";
    if (!label) label = e.getAttribute("aria-label") ?? "";
    if (!label) {
      const group = e.closest("[data-test-form-element], .fb-dash-form-element, .jobs-easy-apply-form-element, fieldset");
      label = (group?.querySelector("label, legend, span") as HTMLElement | null)?.innerText ?? "";
    }
    let required = e.required || e.getAttribute("aria-required") === "true" || /\*/.test(label);
    if (!label) {
      // Grid rows like Shine's "Flutter [Select Years]": the row's text sits beside the field's wrapper,
      // and the question ("Specify your experience for each of these skills*") is above the grid.
      let n: Element | null = e;
      for (let i = 0; i < 3 && n && !label; i++, n = n.parentElement) {
        const prev = n.previousElementSibling as HTMLElement | null;
        const t = prev && !prev.querySelector("input, select, textarea") ? prev.innerText.trim() : "";
        if (t && t.length < 80) label = t;
      }
      if (label) {
        let q: HTMLElement | null = null;
        for (let a = e.parentElement; a && !q && a !== document.body; a = a.parentElement)
          q = a.querySelector(":scope > label, :scope > legend") as HTMLElement | null;
        const qt = q?.innerText.trim() ?? "";
        if (/\*/.test(qt)) required = true;
        label = /experience|years/i.test(qt) ? `How many years of experience do you have with ${label}?` : qt ? `${qt.replace(/\*$/, "")} - ${label}` : label;
      }
    }
    return { label, required };
  }).then((r) => ({ label: clean(r.label), required: r.required }));
}

/**
 * Resume step: LinkedIn lists previously uploaded resumes (newest first) as radio choices or
 * selectable cards. If none is selected, pick the first one.
 */
async function pickResume(form: Locator, answers: ApplyResult["answers"]) {
  const picked = await form.evaluate((root) => {
    const isFile = (t: string) => /\.(pdf|docx?)\b/i.test(t);
    const radios = [...root.querySelectorAll('input[type="radio"]')] as HTMLInputElement[];
    const resumeRadios = radios.filter((r) => {
      const l = (r.id && root.querySelector(`label[for="${CSS.escape(r.id)}"]`)) || r.closest("label") || r.parentElement;
      return isFile((l as HTMLElement | null)?.innerText ?? "");
    });
    if (resumeRadios.length) {
      if (resumeRadios.some((r) => r.checked)) return "";
      const r = resumeRadios[0];
      const l = (r.id && root.querySelector(`label[for="${CSS.escape(r.id)}"]`)) as HTMLElement | null;
      (l ?? r).click();
      return "radio";
    }
    const cards = ([...root.querySelectorAll("[aria-checked], [aria-selected], [class*='document-upload'][class*='card']")] as HTMLElement[])
      .filter((c) => isFile(c.innerText ?? ""));
    if (!cards.length || cards.some((c) => c.getAttribute("aria-checked") === "true" || c.getAttribute("aria-selected") === "true" || /selected/i.test(c.className)))
      return "";
    cards[0].click();
    return "card";
  }).catch(() => "");
  if (picked) {
    answers.push({ question: "Resume", answer: "latest uploaded resume", source: "auto" });
    await pause(600, 1200);
  }
}

/** Fill every field in `modal` it can answer; required ones it can't go to `unknowns`. Also used by other platforms. */
export async function fillStep(page: Page, modal: Locator, job: Job, answers: ApplyResult["answers"], unknowns: Unknown[]) {
  const row = get<{ location: string | null; description: string | null }>("SELECT location, description FROM jobs WHERE id = ?", job.id);
  const jobInfo = { title: job.title, company: job.company, location: row?.location ?? "", description: row?.description ?? "" };
  const ask = async (question: string, fieldType: string, options: string[], required: boolean) => {
    const r = await resolveAnswer({ question, fieldType, options, job: jobInfo });
    if (r.answer == null) {
      if (required) unknowns.push({ question, fieldType, options });
      return null;
    }
    answers.push({ question, answer: r.answer, source: r.source });
    return r.answer;
  };

  // Resume upload, only when the step asks for one and none is attached yet.
  const fileInputs = modal.locator('input[type="file"]');
  if ((await fileInputs.count()) > 0) {
    const text = await modal.innerText();
    const profile = getProfile();
    if (!/\.pdf|\.docx?/i.test(text) && profile.resumePath && fs.existsSync(profile.resumePath)) {
      await fileInputs.first().setInputFiles(profile.resumePath).catch(() => {});
      await pause(1500, 2500);
    }
  }

  await pickResume(modal, answers);

  // Text inputs and textareas.
  const inputs = modal.locator(
    'input[type="text"]:visible, input[type="number"]:visible, input[type="tel"]:visible, input[type="email"]:visible, input:not([type]):visible, textarea:visible',
  );
  for (let i = 0; i < (await inputs.count()); i++) {
    const el = inputs.nth(i);
    if ((await el.inputValue().catch(() => "x")).trim()) continue; // already filled (LinkedIn pre-fills a lot)
    const { label, required } = await labelOf(el);
    if (!label) continue;
    const tag = await el.evaluate((n) => n.tagName.toLowerCase());
    const type = tag === "textarea" ? "textarea" : ((await el.getAttribute("type")) ?? "text");
    const value = await ask(label, type, [], required);
    if (value == null) continue;
    await el.click();
    await el.pressSequentially(value, { delay: typingDelay() });
    // Typeahead fields (city, school...) need a suggestion picked.
    const suggestion = page.locator('[role="listbox"] [role="option"]').first();
    if (await suggestion.isVisible({ timeout: 1200 }).catch(() => false)) {
      await suggestion.click().catch(() => {});
    }
    await pause(300, 700);
  }

  // Dropdowns.
  const selects = modal.locator("select:visible");
  for (let i = 0; i < (await selects.count()); i++) {
    const el = selects.nth(i);
    const { label, required } = await labelOf(el);
    const opts = await el.locator("option").evaluateAll((os) =>
      os.map((o) => ({ text: (o as HTMLOptionElement).text.trim(), value: (o as HTMLOptionElement).value, selected: (o as HTMLOptionElement).selected })),
    );
    const placeholder = (t: string) => /^(select|choose|please select|--)\b/i.test(t);
    const real = opts.filter((o) => o.value && !placeholder(o.text));
    const current = opts.find((o) => o.selected);
    if (current && current.value && !placeholder(current.text)) continue;
    const value = await ask(label, "select", real.map((o) => o.text), required);
    if (value == null) continue;
    await el.selectOption({ label: value }).catch(() => {});
    await pause(300, 700);
  }

  // Radio groups (yes/no questions) and checkbox groups.
  const fieldsets = modal.locator("fieldset:visible");
  for (let i = 0; i < (await fieldsets.count()); i++) {
    const fs_ = fieldsets.nth(i);
    const kind = (await fs_.locator('input[type="radio"]').count()) ? "radio" : (await fs_.locator('input[type="checkbox"]').count()) ? "checkbox" : null;
    if (!kind) continue;
    if ((await fs_.locator("input:checked").count()) > 0) continue;
    const info = await fs_.evaluate((n) => {
      const legend = (n.querySelector("legend") as HTMLElement | null)?.innerText ?? "";
      const options = [...n.querySelectorAll("label")].map((l) => (l as HTMLElement).innerText.trim()).filter(Boolean);
      const required = /\*/.test(legend) || !!n.querySelector("[required], [aria-required='true']");
      return { legend, options, required };
    });
    const question = clean(info.legend);
    if (!question) continue;
    if (info.options.length && info.options.every((o) => /\.(pdf|docx?)\b/i.test(o))) continue; // resume list, handled by pickResume
    // A lone consent checkbox ("I agree to the terms...").
    if (kind === "checkbox" && info.options.length === 1 && /agree|consent|acknowledge|terms|privacy/i.test(info.options[0] + question)) {
      await tick(fs_.locator('input[type="checkbox"]').first(), fs_.locator("label").first());
      answers.push({ question, answer: "checked", source: "consent" });
      continue;
    }
    const value = await ask(question, kind, info.options, info.required || kind === "radio");
    if (value == null) continue;
    await fs_.locator("label", { hasText: value }).first().click().catch(() => {});
    await pause(300, 700);
  }

  // Consent / privacy checkboxes outside a fieldset ("You declare that you have read... [ ] I consent").
  const boxes = modal.locator('input[type="checkbox"]:not(#follow-company-checkbox)');
  for (let i = 0; i < (await boxes.count()); i++) {
    const box = boxes.nth(i);
    if (await box.isChecked().catch(() => true)) continue;
    const text = await box.evaluate((el) => {
      const id = el.getAttribute("id");
      const label = (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) || el.closest("label");
      let block: Element | null = el;
      // Widen to the surrounding question text, but never to a block holding another checkbox.
      for (let k = 0; k < 4 && block?.parentElement && block.parentElement.querySelectorAll('input[type="checkbox"]').length === 1; k++)
        block = block.parentElement;
      return `${(label as HTMLElement | null)?.innerText ?? ""} ${(block as HTMLElement | null)?.innerText ?? ""}`.slice(0, 600);
    }).catch(() => "");
    if (!/\b(i consent|i agree|agree to|consent to|acknowledge|privacy (notice|policy)|terms (and|&) conditions|i declare|declare that)\b/i.test(text)) continue;
    if (/follow\b.*\b(company|page)|marketing|newsletter|promotional/i.test(text)) continue;
    const id = await box.getAttribute("id");
    await tick(box, id ? modal.locator(`label[for="${id}"]`).first() : box.locator("xpath=ancestor::label[1]"));
    answers.push({ question: clean(text).slice(0, 120), answer: "checked", source: "consent" });
  }
}

/** Tick a checkbox: click its label, then fall back to checking the input directly. */
async function tick(box: Locator, label: Locator) {
  await label.click({ timeout: 3000 }).catch(() => {});
  await pause(200, 400);
  if (!(await box.isChecked().catch(() => false))) await box.check({ force: true, timeout: 3000 }).catch(() => {});
}

async function closeModal(page: Page) {
  await page.locator('button[aria-label="Dismiss"]').first().click({ timeout: 3000 }).catch(() => {});
  await pause(600, 1000);
  await page.getByRole("button", { name: /discard/i }).first().click({ timeout: 3000 }).catch(() => {});
  await pause(400, 800);
}

const ACTION = /continue to next step|^next$|^review|^preview|^submit( application)?$/i;
const SENT = /application was sent|your application was sent|application submitted/i;

/** True when LinkedIn shows "Your application was sent" (in any frame or pop-up). */
async function sentShown(page: Page, waitMs = 0): Promise<boolean> {
  const until = Date.now() + waitMs;
  do {
    for (const frame of page.frames()) {
      if (await frame.getByText(SENT).first().isVisible().catch(() => false)) return true;
    }
    if (waitMs) await pause(400, 600);
  } while (Date.now() < until);
  return false;
}

const DIALOG = '[role="dialog"]:visible, dialog[open], [aria-modal="true"]:visible';

/** The visible apply pop-up: the dialog (in any frame) that holds the form's action buttons. */
async function findDialog(page: Page): Promise<Locator | null> {
  for (const frame of page.frames()) {
    const d = frame.locator(DIALOG).filter({ has: frame.getByRole("button", { name: ACTION }) }).last();
    if (await d.isVisible().catch(() => false)) return d;
  }
  return null;
}

const ERROR_TEXT = /invalid input|enter a (valid|whole|decimal)|please (enter|select|make a selection)|must be (a|an|between|less|greater)|is required/i;

const errorsIn = async (modal: Locator) => {
  const classic = await modal.locator(".artdeco-inline-feedback--error:visible, [data-test-form-element-error-messages]:visible").allInnerTexts();
  if (classic.length) return classic;
  // Newer layout: no stable class names, so look for the error wording itself.
  return (await modal.getByText(ERROR_TEXT).allInnerTexts().catch(() => [] as string[])).filter((t) => t.length < 200);
};

/** Where the form is: LinkedIn's progress bar value, or the "2/4 pages" text in the newer layout. */
async function progressOf(modal: Locator, step: number): Promise<string> {
  const v = await modal.locator('[role="progressbar"], progress').first().getAttribute("aria-valuenow", { timeout: 500 }).catch(() => null);
  if (v) return v;
  const m = (await modal.innerText().catch(() => "")).match(/(\d+)\s*\/\s*(\d+)\s*pages?/i);
  return m ? m[0] : `step-${step}`;
}

/**
 * Forms often want a bare number ("10", not "10 LPA"; "2", not "2 years"). Rewrite every visible
 * text field holding a number plus words to just the number. Returns how many fields changed.
 */
async function numbersOnly(modal: Locator): Promise<number> {
  const inputs = modal.locator('input[type="text"]:visible, input:not([type]):visible, input[type="number"]:visible');
  let changed = 0;
  for (let i = 0; i < (await inputs.count()); i++) {
    const el = inputs.nth(i);
    const v = (await el.inputValue().catch(() => "")).trim();
    const m = v.match(/^[^\d]*?(\d+(?:\.\d+)?)\s*[a-zA-Z₹$%+.,/\s-]+$/) ?? v.match(/^[₹$]\s*(\d+(?:\.\d+)?)$/);
    if (!m || m[1] === v) continue;
    await el.fill(m[1]);
    changed++;
    await pause(200, 400);
  }
  return changed;
}

export async function easyApply(page: Page, job: Job): Promise<ApplyResult> {
  const answers: ApplyResult["answers"] = [];
  await page.goto(`https://www.linkedin.com/jobs/view/${job.external_id}/`, { waitUntil: "domcontentloaded" });
  await pause(2000, 3500);
  if (!(await ensureLoggedIn(page))) return { status: "failed", reason: "Not logged in", answers };

  const body = await page.locator("main").innerText().catch(() => "");
  if (/no longer accepting applications/i.test(body)) return { status: "skipped", reason: "No longer accepting applications", answers };
  if (/Applied\s+\d+\s+\w+\s+ago|Application submitted/i.test(body)) return { status: "skipped", reason: "Already applied", answers };

  const main = page.locator("main");
  // This job's own button only: named exactly "Easy Apply" (recommended-job cards below also mention Easy Apply).
  const button = main.getByRole("button", { name: /^\s*easy apply\s*$/i }).or(main.getByRole("link", { name: /^\s*easy apply\s*$/i }))
    .or(main.locator('[aria-label^="Easy Apply to" i]')).first();
  if (!(await button.isVisible({ timeout: 5000 }).catch(() => false))) {
    // Really a company-site job (LinkedIn shows "Apply ↗"): use the company-site flow when it's switched on.
    const ext = main.locator('[aria-label="Apply on company website" i]').or(main.getByRole("link", { name: /^\s*apply\s*$/i })).first();
    if (await ext.isVisible().catch(() => false)) {
      run("UPDATE jobs SET apply_type = 'external' WHERE id = ?", job.id);
      if (getSettings().externalApply) return applyExternal(page, { ...job, url: `https://www.linkedin.com/jobs/view/${job.external_id}/` });
      return { status: "skipped", reason: "Applies on company site", answers };
    }
    return { status: "skipped", reason: "No Easy Apply button", answers };
  }
  await safeClick(button);
  await pause(2000, 3000);

  if (/reached the (daily )?(easy apply )?(application )?limit|limit daily submissions/i.test(await page.locator("body").innerText())) {
    return { status: "limit_reached", reason: "LinkedIn daily Easy Apply limit reached", answers };
  }

  // LinkedIn shows the form as a pop-up (sometimes while the address changes to /apply/), or as a
  // full page at /jobs/view/<id>/apply/. Prefer a pop-up; fall back to <main> only on the full page.
  let modal: Locator | null = null;
  for (let i = 0; i < 24 && !modal; i++) {
    modal = await findDialog(page);
    if (!modal && i >= 8 && /\/apply\b/.test(page.url())) {
      const main = page.locator("main").first();
      if (await main.getByRole("button", { name: ACTION }).first().isVisible().catch(() => false)) modal = main;
    }
    if (!modal) await pause(500, 700);
  }
  if (!modal) {
    const shot = await screenshot(page, `noform-${job.id}`);
    logEvent(`Easy Apply form not found; saved page copy ${await saveHtml(page, `noform-${job.id}`)}`, job.id, "warn");
    return { status: "failed", reason: "Easy Apply form did not open", answers, screenshot: shot };
  }

  let stuckCount = 0;
  let lastProgress = "";
  let numericRetried = false;
  for (let step = 0; step < 15; step++) {
    const unknowns: Unknown[] = [];
    await fillStep(page, modal, job, answers, unknowns);

    if (unknowns.length) {
      const shot = await screenshot(page, `q-${job.id}`);
      for (const u of unknowns) {
        run(
          "INSERT INTO action_items(job_id, kind, question, field_type, options_json, screenshot) VALUES(?, 'question', ?, ?, ?, ?)",
          job.id, u.question, u.fieldType, JSON.stringify(u.options), shot,
        );
      }
      await closeModal(page);
      return { status: "action_needed", reason: `${unknowns.length} question(s) need your answer`, answers, screenshot: shot };
    }

    // Don't follow the company automatically.
    const follow = modal.locator('input[type="checkbox"]#follow-company-checkbox');
    if (await follow.isChecked().catch(() => false)) await modal.locator('label[for="follow-company-checkbox"]').click().catch(() => {});

    const btn = async (name: RegExp) => {
      const own = modal!.getByRole("button", { name }).first();
      if (await own.isVisible().catch(() => false)) return own;
      for (const frame of page.frames()) {
        const b = frame.locator(DIALOG).getByRole("button", { name }).first();
        if (await b.isVisible().catch(() => false)) return b;
      }
      return page.getByRole("button", { name }).first();
    };
    const submit = await btn(/^submit( application)?$/i);
    const review = await btn(/^(review|preview)/i);
    const next = await btn(/continue to next step|^next$/i);

    if (await submit.isVisible().catch(() => false)) {
      await pause(800, 1600);
      await safeClick(submit);
      await pause(2500, 4000);
      let done = await sentShown(page, 8000);
      // LinkedIn sometimes answers "We couldn't submit your application. Please try again.": try again (twice).
      for (let retry = 0; retry < 2 && !done; retry++) {
        const failedToast = await page.getByText(/couldn.t submit your application|something went wrong|please try again/i).first().isVisible().catch(() => false);
        if (!failedToast || !(await submit.isVisible().catch(() => false))) break;
        logEvent(`LinkedIn couldn't submit (its own error); trying again (${retry + 1}/2)`, job.id, "warn");
        await page.getByRole("button", { name: /dismiss/i }).first().click({ timeout: 2000 }).catch(() => {});
        await pause(4000, 7000);
        await safeClick(submit);
        await pause(2500, 4000);
        done = await sentShown(page, 8000);
      }
      const shot = await screenshot(page, `applied-${job.id}`);
      const liError = !done && (await page.getByText(/couldn.t submit your application/i).first().isVisible().catch(() => false));
      await page.getByRole("button", { name: /dismiss|done/i }).first().click({ timeout: 3000 }).catch(() => {});
      return done
        ? { status: "applied", answers, screenshot: shot }
        : { status: "failed", reason: liError ? "LinkedIn couldn't submit the application (its own error, tried 3 times)" : "Submitted but no confirmation seen", answers, screenshot: shot };
    }
    if (await review.isVisible().catch(() => false)) await safeClick(review);
    else if (await next.isVisible().catch(() => false)) await safeClick(next);
    else if (await sentShown(page, 3000)) {
      // The last click already submitted (LinkedIn's final button wording varies).
      const shot = await screenshot(page, `applied-${job.id}`);
      await page.getByRole("button", { name: /dismiss|done|not now/i }).first().click({ timeout: 3000 }).catch(() => {});
      return { status: "applied", answers, screenshot: shot };
    } else {
      const shot = await screenshot(page, `nobtn-${job.id}`);
      logEvent(`No Next/Review/Submit button found; saved page copy ${await saveHtml(page, `nobtn-${job.id}`)}`, job.id, "warn");
      await closeModal(page);
      return { status: "failed", reason: "Could not find Next/Review/Submit button", answers, screenshot: shot };
    }
    await pause(1200, 2200);

    // Did the step advance? If validation errors remain, hand the questions to a human.
    const errs = await errorsIn(modal);
    const progress = await progressOf(modal, step);
    if (errs.length && progress === lastProgress && !numericRetried) {
      // First try: strip units ("10 LPA" -> "10") and press the button again on the next loop.
      numericRetried = true;
      if ((await numbersOnly(modal)) > 0) {
        logEvent(`Form rejected an answer (${errs[0]}); retrying with numbers only`, job.id);
        continue;
      }
    }
    if (errs.length && progress === lastProgress) stuckCount++;
    else stuckCount = 0;
    lastProgress = progress;
    if (stuckCount >= 1 && errs.length) {
      const shot = await screenshot(page, `err-${job.id}`);
      const labels = await modal
        .locator(".artdeco-inline-feedback--error:visible")
        .evaluateAll((els) =>
          els.map((e) => {
            const g = e.closest("[data-test-form-element], .fb-dash-form-element, fieldset");
            return ((g?.querySelector("label, legend") as HTMLElement | null)?.innerText ?? "").split("\n")[0].replace(/\*$/, "").trim();
          }),
        );
      for (const [i, q] of labels.entries()) {
        run(
          "INSERT INTO action_items(job_id, kind, question, field_type, note, screenshot) VALUES(?, 'question', ?, 'text', ?, ?)",
          job.id, q || "Unlabelled field", `The form rejected the answer: ${errs[i] ?? errs[0]}`, shot,
        );
      }
      await closeModal(page);
      logEvent(`Validation errors: ${errs.join(" | ")}`, job.id, "warn");
      return { status: "action_needed", reason: "Form rejected an answer", answers, screenshot: shot };
    }
  }
  await closeModal(page);
  return { status: "failed", reason: "Too many steps", answers };
}
