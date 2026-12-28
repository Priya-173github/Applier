import type { Locator, Page } from "playwright";
import fs from "node:fs";
import { get, logEvent, run } from "../../lib/db";
import { getProfile, getSettings } from "../../lib/config";
import { applyNaukriExternal } from "../external/apply";
import { resolveAnswer, matchOption } from "../../lib/answers";
import { pause, safeClick, saveHtml, screenshot, typingDelay } from "../browser";
import { fillStep, type ApplyResult, type Unknown } from "../linkedin/easyApply";
import { naukriLoginNeeded, raiseNaukriLogin, readNaukriJob } from "./discover";

type NJob = { id: number; external_id: string; url: string; title: string; company: string };

const SENT = /successfully applied|you have successfully applied|applied successfully|application (sent|submitted)|thank(s| you) for applying|^applied to\b/i;
const LIMIT = /daily (apply )?(quota|limit)|reached (the|your) (daily )?(limit|quota)|apply limit/i;

async function isApplied(page: Page): Promise<boolean> {
  if (await page.getByText(SENT).first().isVisible().catch(() => false)) return true;
  if (await page.locator("#already-applied:visible, [class*='apply-message' i]:visible").first().isVisible().catch(() => false)) return true;
  return page.locator("#apply-button:visible").filter({ hasText: /^\s*applied\s*$/i }).first().isVisible().catch(() => false);
}

/** Naukri's chat-style question drawer (one question at a time). */
function chatDrawer(page: Page): Locator {
  return page.locator('[class*="chatbot_Drawer" i]:visible, [class*="chatbot_drawer" i]:visible, [class*="chatbot-container" i]:visible').last();
}

/** Short acknowledgements the bot sends between questions; never a question. */
const FILLER = /^(got it|great|thanks?( you)?|thank you[^?]*|ok(ay)?|noted|perfect|awesome|hi\b[^?]*|hello\b[^?]*|kindly answer[^?]*)[.!]*$/i;


/** Upload your resume to any file field in the drawer / pop-up. Returns true when one was there. */
async function uploadResume(scope: Locator): Promise<boolean> {
  const file = scope.locator('input[type="file"]');
  if (!(await file.count())) return false;
  const p = getProfile().resumePath;
  if (!p || !fs.existsSync(p)) return false;
  await file.first().setInputFiles(p).catch(() => {});
  return true;
}

/**
 * Naukri's chat wants the "Upload Resume" chip clicked; that opens a file picker, which gets your file.
 * (Putting the file straight into the hidden field makes Naukri answer "File upload was unsuccessful".)
 */
async function uploadResumeInChat(page: Page, drawer: Locator): Promise<boolean> {
  const p = getProfile().resumePath;
  if (!p || !fs.existsSync(p)) return false;
  const chip = drawer.locator('[class*="chip" i]:visible').filter({ hasText: /upload/i }).first();
  if (await chip.isVisible().catch(() => false)) {
    try {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 6000 }), chip.click()]);
      await chooser.setFiles(p);
      return true;
    } catch { /* no picker opened: fall back to the file field */ }
  }
  return uploadResume(drawer);
}

/** All bot messages so far (text). */
async function botTexts(drawer: Locator): Promise<string[]> {
  return (await drawer.locator('[class*="botMsg" i], [class*="bot-msg" i], [class*="botItem" i]').allInnerTexts().catch(() => [] as string[]))
    .map((t) => t.replace(/\s+/g, " ").trim());
}

async function botCount(drawer: Locator): Promise<number> {
  return drawer.locator('[class*="botMsg" i], [class*="bot-msg" i], [class*="botItem" i]').count();
}

/**
 * Answers the chat questions one by one. Returns unknown questions (to ask you) or [] when done.
 */
async function answerChat(page: Page, job: NJob, jobInfo: { title: string; company: string; location?: string; description?: string },
  answers: ApplyResult["answers"], state: { resumeTries: number }): Promise<Unknown[]> {
  let seen = 0; // bot messages already handled
  let lastWasResume = false;
  for (let q = 0; q < 25; q++) {
    const drawer = chatDrawer(page);
    if (!(await drawer.isVisible().catch(() => false)) || (await isApplied(page))) return [];
    // Wait for a NEW question (by message count, so a repeated "Please upload your resume." still counts).
    let question = "";
    for (let w = 0; w < 20; w++) {
      const texts = await botTexts(drawer);
      const real = texts.slice(seen).filter((t) => t && !FILLER.test(t));
      if (real.length) { question = real[real.length - 1]; seen = texts.length; break; }
      if (await isApplied(page) || !(await drawer.isVisible().catch(() => false))) return [];
      await pause(400, 600);
    }
    if (!question) {
      // An upload that got no reply at all (e.g. the same file picked again): move on with "I'll do it later".
      const later = drawer.locator('[class*="chip" i]:visible').filter({ hasText: /later|skip/i }).first();
      if (lastWasResume && (await later.isVisible().catch(() => false))) {
        await later.click().catch(() => {});
        answers.push({ question: "Resume upload", answer: "I'll do it later (upload got no reply)", source: "profile" });
        logEvent(`Naukri: resume upload got no reply; chose "I'll do it later"`, job.id, "warn");
        lastWasResume = false;
        await pause(1500, 2500);
        continue;
      }
      return []; // nothing new to answer
    }
    lastWasResume = false;

    // Resume request: click "Upload Resume" and give the picker your file. After 2 failed tries,
    // "I'll do it later" (it's a profile update; Naukri already has a resume) so the application goes on.
    if (/\b(resume|cv)\b/i.test(question)) {
      const later = drawer.locator('[class*="chip" i]:visible').filter({ hasText: /later|skip/i }).first();
      state.resumeTries++;
      lastWasResume = true;
      const uploaded = state.resumeTries <= 2 && (await uploadResumeInChat(page, drawer));
      if (uploaded) {
        answers.push({ question, answer: "(uploaded your resume)", source: "profile" });
        logEvent(`Naukri: uploaded resume (${getProfile().resumePath.split("/").pop()}) for "${question.slice(0, 80)}"`, job.id);
        await pause(1500, 2500);
        const send = drawer.locator('.send:not(.disabled) [class*="sendMsg" i]:visible').first();
        if (await send.isVisible().catch(() => false)) await safeClick(send);
      } else if (await later.isVisible().catch(() => false)) {
        await later.click().catch(() => {});
        answers.push({ question, answer: "I'll do it later (resume upload didn't go through)", source: "profile" });
        logEvent(`Naukri: resume upload didn't go through; chose "I'll do it later"`, job.id, "warn");
      } else return [];
      await pause(1500, 2500);
      continue;
    }

    // Choices: radio buttons / checkboxes (with labels) or clickable chips.
    const radios = drawer.locator('input[type="radio"]');
    const checks = drawer.locator('input[type="checkbox"]');
    const chips = drawer.locator('[class*="chip" i]:visible, [class*="suggestion" i]:visible');
    const labelsOf = async (inputs: Locator) => {
      const out: { text: string; el: Locator }[] = [];
      for (let i = 0; i < (await inputs.count()); i++) {
        const el = inputs.nth(i);
        const id = await el.getAttribute("id");
        const lab = id ? drawer.locator(`label[for="${id}"]`) : el.locator("xpath=ancestor::label[1]");
        const text = ((await lab.first().innerText().catch(() => "")) || (await el.getAttribute("value")) || "").trim();
        if (text) out.push({ text, el: (await lab.count()) ? lab.first() : el });
      }
      return out;
    };
    let choices = await labelsOf(radios);
    let kind = "radio";
    if (!choices.length) { choices = await labelsOf(checks); kind = "checkbox"; }
    if (!choices.length) {
      // Only the innermost chips (their wrappers also have "chip" in the class), no duplicates,
      // and never "Skip this question" / "I'll do it later": those aren't answers.
      for (let i = 0; i < (await chips.count()); i++) {
        const c = chips.nth(i);
        if (await c.evaluate((n) => !!n.querySelector('[class*="chip" i], [class*="suggestion" i]')).catch(() => true)) continue;
        const t = ((await c.innerText().catch(() => "")) || "").trim();
        if (!t || t.length >= 80 || /^(skip( this question)?|i'?ll do it later|later)$/i.test(t) || choices.some((x) => x.text === t)) continue;
        choices.push({ text: t, el: c });
      }
      kind = "radio";
    }
    const input = drawer.locator('[contenteditable="true"]:visible, textarea:visible, input[type="text"]:visible, input:not([type]):visible').first();
    const hasInput = await input.isVisible().catch(() => false);
    if (!choices.length && !hasInput) { await pause(600, 900); if (q > 3) return []; continue; }

    const options = choices.map((c) => c.text);
    const r = await resolveAnswer({ question, fieldType: choices.length ? kind : "text", options, job: jobInfo });
    if (r.answer == null) return [{ question, fieldType: choices.length ? kind : "text", options }];
    answers.push({ question, answer: r.answer, source: r.source });

    const before = await botCount(drawer);
    if (choices.length) {
      const pick = matchOption(r.answer, options) ?? r.answer;
      const hit = choices.find((c) => c.text === pick) ?? choices.find((c) => c.text.toLowerCase().includes(String(pick).toLowerCase()));
      if (!hit) return [{ question, fieldType: kind, options }];
      await hit.el.click().catch(() => {});
    } else {
      await input.click().catch(() => {});
      await input.pressSequentially(r.answer, { delay: typingDelay() });
    }
    await pause(400, 700);
    const save = drawer.locator('[class*="sendMsg" i]:visible, [class*="send-msg" i]:visible').or(drawer.getByRole("button", { name: /^(save|send|submit|next|done)$/i })).first();
    if (await save.isVisible().catch(() => false)) await safeClick(save);
    else if (hasInput && !choices.length) await page.keyboard.press("Enter").catch(() => {});
    // Wait for the next question or the confirmation.
    for (let i = 0; i < 12; i++) {
      await pause(400, 600);
      if ((await isApplied(page)) || (await botCount(drawer).catch(() => 0)) > before || !(await drawer.isVisible().catch(() => false))) break;
    }
  }
  return [];
}

export async function applyNaukri(page: Page, job: NJob): Promise<ApplyResult> {
  const answers: ApplyResult["answers"] = [];
  const j = await readNaukriJob(page, job.url);
  if (j.gone) return { status: "skipped", reason: "Job no longer available", answers };
  if (j.applied) return { status: "skipped", reason: "Already applied", answers };

  const apply = page.locator("#apply-button:visible").or(page.getByRole("button", { name: /^apply$/i })).first();
  if (!(await apply.isVisible({ timeout: 5000 }).catch(() => false))) {
    if (j.external && getSettings().externalApply) {
      run("UPDATE jobs SET apply_type = 'external' WHERE id = ?", job.id);
      return applyNaukriExternal(page, job);
    }
    return { status: "skipped", reason: j.external ? "Applies on company site" : "No Apply button", answers };
  }

  const popup = page.context().waitForEvent("page", { timeout: 4000 }).catch(() => null);
  await safeClick(apply);
  await pause(1500, 2500);
  const tab = await popup;
  if (tab && !/naukri\.com/.test(tab.url())) {
    await tab.close().catch(() => {});
    if (getSettings().externalApply) {
      run("UPDATE jobs SET apply_type = 'external' WHERE id = ?", job.id);
      return applyNaukriExternal(page, job);
    }
    return { status: "skipped", reason: "Applies on company site", answers };
  }
  if (await naukriLoginNeeded(page)) {
    await raiseNaukriLogin(page);
    return { status: "failed", reason: "Naukri login needed", answers };
  }
  if (await page.getByText(LIMIT).first().isVisible().catch(() => false))
    return { status: "limit_reached", reason: "Naukri's daily apply limit reached", answers };

  const row = get<{ location: string | null; description: string | null }>("SELECT location, description FROM jobs WHERE id = ?", job.id);
  const jobInfo = { title: job.title, company: job.company, location: row?.location ?? "", description: row?.description ?? "" };

  const chatState = { resumeTries: 0 };
  // Questions: Naukri's chat drawer, or (some employers) a normal form in a pop-up.
  for (let step = 0; step < 4 && !(await isApplied(page)); step++) {
    let unknowns: Unknown[] = [];
    if (await chatDrawer(page).isVisible().catch(() => false)) {
      unknowns = await answerChat(page, job, jobInfo, answers, chatState);
    } else {
      const form = page.locator('[role="dialog"]:visible, [aria-modal="true"]:visible, [class*="modal" i]:visible')
        .filter({ has: page.locator("input:visible, textarea:visible, select:visible") }).last();
      if (!(await form.isVisible().catch(() => false))) { await pause(700, 1000); continue; }
      if (await uploadResume(form)) answers.push({ question: "Resume", answer: "(uploaded your resume)", source: "profile" });
      await fillStep(page, form, job, answers, unknowns);
      if (!unknowns.length) {
        const btn = form.getByRole("button", { name: /^(submit|apply|save|continue|next|done)$/i }).last();
        if (await btn.isVisible().catch(() => false)) { await safeClick(btn); await pause(1200, 2000); }
      }
    }
    if (unknowns.length) {
      const shot = await screenshot(page, `naukri-q-${job.id}`);
      await saveHtml(page, `naukri-q-${job.id}`).catch(() => "");
      for (const u of unknowns)
        run("INSERT INTO action_items(job_id, kind, question, field_type, options_json, screenshot) VALUES(?, 'question', ?, ?, ?, ?)",
          job.id, u.question, u.fieldType, JSON.stringify(u.options), shot);
      await page.keyboard.press("Escape").catch(() => {});
      return { status: "action_needed", reason: `${unknowns.length} question(s) need your answer`, answers, screenshot: shot };
    }
  }

  let done = false;
  for (let i = 0; i < 12 && !done; i++) {
    done = await isApplied(page);
    if (!done) await pause(400, 600);
  }
  if (!done && (await page.getByText(LIMIT).first().isVisible().catch(() => false)))
    return { status: "limit_reached", reason: "Naukri's daily apply limit reached", answers };
  const shot = await screenshot(page, `${done ? "naukri-applied" : "naukri-unsure"}-${job.id}`);
  if (!done) logEvent(`Naukri: no confirmation after Apply; saved page copy ${await saveHtml(page, `naukri-unsure-${job.id}`)}`, job.id, "warn");
  return done
    ? { status: "applied", answers, screenshot: shot }
    : { status: "failed", reason: "Clicked Apply but no confirmation seen", answers, screenshot: shot };
}
