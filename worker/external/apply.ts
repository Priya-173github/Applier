/**
 * Applying on a company's own website (LinkedIn jobs whose Apply button opens the company site).
 * Flow: LinkedIn job -> Apply (new tab) -> company job page -> "Apply for this position" / "Apply" ->
 * fill the form from your profile, resume and Answer bank -> submit -> look for a thank-you message.
 * Sites that need an account, a captcha or that we can't fill go to Action needed with the link.
 */
import fs from "node:fs";
import type { Locator, Page } from "playwright";
import { get, logEvent, run } from "../../lib/db";
import { getProfile } from "../../lib/config";
import { matchOption, resolveAnswer } from "../../lib/answers";
import { pause, safeClick, saveHtml, screenshot } from "../browser";
import type { ApplyResult, Unknown } from "../linkedin/easyApply";
import { naukriLoginNeeded, raiseNaukriLogin } from "../naukri/discover";
import { handleAccountWall, looksLikeAccountWall } from "./account";

type XJob = { id: number; external_id: string; url: string; title: string; company: string };

/** Sites that always need an account (or are multi-page portals we can't do yet). */
/** Sites where the agent can't make an account itself (Amazon sign-in needs a phone code). */
const NO_SIGNUP = /amazon\.jobs|atoz\.amazon/i;
const APPLY_BTN = /^\W*(click here to apply|apply here|apply( now| online| manually)?|apply for (this|the) (position|job|role|opening|vacancy)|apply to (this|the) job|start (your )?application|i'?m interested|submit (your )?application|send (your )?(cv|resume))\W*$/i;
const SUBMIT_BTN = /^(submit( (your )?application)?|apply( now)?|apply for this (position|job|role)|send( application)?|finish|complete( application)?)$/i;
const NEXT_BTN = /^(next|continue|save (and|&) continue|proceed)$/i;
const SENT = /thank(s| you)( so much)? for (applying|your (application|interest|submission)|submitting|reaching out|contacting)|got it\.? thanks|we('ll| will) (reply|respond|get back|be in touch|contact you|review)|(application|submission|form) (has been |was )?(sent|submitted|received) successfully|successfully (sent|received)|application (has been |was )?(received|submitted|sent|successful)|successfully (applied|submitted)|we('ve| have) received your application|your application is (in|complete)/i;
const ACCOUNT_TEXT = /sign in to apply|log ?in to apply|create (an |your )?account to (apply|continue)|register to apply/i;

/** Hand the job to you: Action needed item with the company link. */
function manual(job: XJob, url: string, why: string): ApplyResult {
  run("INSERT INTO action_items(job_id, kind, question) VALUES(?, 'manual', ?)", job.id,
    `Apply on ${job.company}'s site yourself (${why}). Open the job: ${url}`);
  logEvent(`Company site for ${job.title} @ ${job.company}: ${why}; added to Action needed`, job.id, "warn");
  return { status: "action_needed", reason: `Apply on the company site yourself (${why})`, answers: [] };
}

/** Question text for any form field, however the site labels it. */
async function fieldInfo(el: Locator): Promise<{ label: string; required: boolean }> {
  return el.evaluate((node) => {
    const e = node as HTMLInputElement;
    // Text of a label without invisible characters, the field's own options, or validation messages.
    const ERR = /(please (fill (out|in)|select|enter|choose|provide)[^.!]*[.!]?|this field is required\.?|field is required\.?|is required\.?$|invalid[^.]*\.)/gi;
    const clean = (t: string) => t.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").replace(ERR, " ").replace(/\s+/g, " ").trim();
    const txt = (n: Element | null | undefined) => {
      if (!n) return "";
      const c = n.cloneNode(true) as HTMLElement;
      c.querySelectorAll("select, option, input, textarea, [class*='error' i], [role='alert'], [aria-hidden='true'], script, style").forEach((x) => x.remove());
      return clean(c.textContent ?? "");
    };
    const ok = (t: string) => /[a-z]{2,}/i.test(t);
    const fieldsIn = (n: Element) => n.querySelectorAll("input:not([type=hidden]), select, textarea").length;
    let label = "";
    if (e.id) label = txt(document.querySelector(`label[for="${CSS.escape(e.id)}"]`));
    if (!ok(label) && e.getAttribute("aria-labelledby"))
      label = e.getAttribute("aria-labelledby")!.split(" ").map((id) => txt(document.getElementById(id))).join(" ");
    if (!ok(label)) label = clean(e.getAttribute("aria-label") ?? "");
    if (!ok(label) && e.closest("label")) label = txt(e.closest("label"));
    if (!ok(label)) {
      // The nearest wrapper holding only this field: its label/legend/heading, or a short text line just before it
      // (e.g. <p>Full Name</p><div><input></div>).
      for (let a: Element | null = e.parentElement, i = 0; a && i < 6 && !ok(label); a = a.parentElement, i++) {
        if (fieldsIn(a) > 1 && !(e.type === "radio" || e.type === "checkbox")) break;
        for (const l of a.querySelectorAll("label, legend, [class*='label' i], h3, h4, h5, h6")) {
          if (l.contains(e) || l.closest("[aria-hidden='true']")) continue;
          const t = txt(l);
          if (ok(t)) { label = t; break; }
        }
        if (ok(label)) break;
        for (let s = a.previousElementSibling, k = 0; s && k < 2 && !ok(label); s = s.previousElementSibling, k++) {
          if (fieldsIn(s) > 0) break;
          const t = txt(s);
          if (ok(t) && t.length <= 120) label = t;
        }
      }
    }
    if (!ok(label)) label = clean(e.getAttribute("placeholder") ?? "").replace(/^(enter|select|type|search)\s+(your\s+)?/i, "");
    if (!ok(label) && e.name) label = e.name.replace(/.*[.[]/, "").replace(/[_\]-]+/g, " ");
    if (!ok(label)) label = "";
    let required = e.required || e.getAttribute("aria-required") === "true" || /\*/.test(label);
    for (let a = e.parentElement, i = 0; a && i < 5 && !required; a = a.parentElement, i++)
      if (fieldsIn(a) <= 1 && a.querySelector("[class*='required' i]")) required = true;
    return { label: label.replace(/\*/g, "").replace(/\s+/g, " ").trim().slice(0, 300), required };
  });
}

async function isFilled(el: Locator) {
  return ((await el.inputValue().catch(() => "x")) || "").trim().length > 0;
}

/** Refuse answers that can't belong in the field (an email box gets an email, a phone box a number, a name no digits). */
function fits(label: string, type: string, value: string): boolean {
  const l = label.toLowerCase();
  if (type === "email" || /\be-?mail\b/.test(l)) return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value.trim());
  if (type === "tel" || /\b(phone|mobile|whatsapp|contact (number|no))\b/.test(l)) { const d = value.replace(/\D/g, ""); return d.length >= 7 && d.length <= 15; }
  if (/\blinkedin\b/.test(l)) return /linkedin\.com/i.test(value);
  if (/\b(github|portfolio|website|url)\b/.test(l) && !/\?/.test(l)) return /^https?:\/\/|\.[a-z]{2,}/i.test(value);
  if (/^(full |first |last |middle |sur)?name\b|^(your )?name$/.test(l)) return !/\d/.test(value) && value.trim().length > 1;
  return true;
}

export async function fillForm(page: Page, job: XJob, jobInfo: { title: string; company: string; location?: string; description?: string },
  answers: ApplyResult["answers"], unknowns: Unknown[]) {
  const profile = getProfile();
  const ask = async (question: string, fieldType: string, options: string[], required: boolean, name = "") => {
    if (!/[a-z]{2,}/i.test(question)) return null; // no readable question: never guess
    // Optional extras (education / work-history blocks, dates, summaries) are left empty rather than guessed:
    // your resume is attached and covers them.
    if (!required && (/education|experience|employment|work_?history/i.test(name) || /^(start|end|from|to)( date)?$|summary|description|industry|discipline/i.test(question))) return null;
    const r = await resolveAnswer({ question, fieldType, options, job: jobInfo });
    if (!required && r.source === "inferred") return null; // optional + only a guess: leave it
    if (r.answer == null) {
      if (required) unknowns.push({ question, fieldType, options });
      return null;
    }
    answers.push({ question, answer: r.answer, source: r.source });
    return r.answer;
  };

  // 1. Resume (file fields, often hidden behind "Drag and drop / Upload"). Skip cover letters and "autofill".
  const files = page.locator('input[type="file"]');
  for (let i = 0; i < (await files.count()); i++) {
    const f = files.nth(i);
    const ctx = await f.evaluate((n) => {
      let a: Element | null = n;
      for (let k = 0; k < 5 && a?.parentElement && a.parentElement.querySelectorAll('input[type="file"]').length === 1; k++) a = a.parentElement;
      return ((a as HTMLElement | null)?.innerText ?? "").slice(0, 300);
    }).catch(() => "");
    if (/cover|autofill|auto-fill|parse|photo|picture|transcript/i.test(ctx)) continue;
    if (!/resume|cv|curriculum/i.test(ctx) && (await files.count()) > 1) continue;
    if (profile.resumePath && fs.existsSync(profile.resumePath)) {
      await f.setInputFiles(profile.resumePath).catch(() => {});
      answers.push({ question: "Resume", answer: profile.resumePath.split("/").pop()!, source: "profile" });
      await pause(1500, 2500);
    }
  }

  // Sections 2-4 run twice: answering a dropdown can reveal new fields (e.g. "Why do you want to work in Jind?").
  // Each field is tried once (marked), so the second pass only looks at fields that just appeared.
  const firstTry = (el: Locator) => el.evaluate((n) => { const t = n.hasAttribute("data-applier-tried"); n.setAttribute("data-applier-tried", "1"); return !t; }).catch(() => false);
  for (let pass = 0; pass < 2; pass++) {
  // 2. Text fields.
  const inputs = page.locator(
    'input[type="text"]:visible, input[type="email"]:visible, input[type="tel"]:visible, input[type="url"]:visible, input[type="number"]:visible, input:not([type]):visible, textarea:visible',
  );
  for (let i = 0; i < (await inputs.count()); i++) {
    const el = inputs.nth(i);
    if (await isFilled(el)) continue;
    if (!(await firstTry(el))) continue;
    if ((await el.getAttribute("role")) === "combobox" || (await el.getAttribute("aria-readonly")) === "true" || (await el.getAttribute("readonly")) != null) continue;
    if (/recaptcha|captcha/i.test((await el.getAttribute("name")) ?? "")) continue;
    const { label, required } = await fieldInfo(el);
    const type = (await el.evaluate((n) => n.tagName)) === "TEXTAREA" ? "textarea" : ((await el.getAttribute("type")) ?? "text");
    let value = await ask(label, type, [], required, (await el.getAttribute("name")) ?? (await el.getAttribute("id")) ?? "");
    if (value == null) continue;
    if (!fits(label, type, value)) {
      logEvent(`Company form: "${value.slice(0, 40)}" doesn't fit "${label.slice(0, 60)}"; left empty`, job.id, "warn");
      answers.pop();
      if (required) unknowns.push({ question: label, fieldType: type, options: [] });
      continue;
    }
    if (type === "tel") {
      const code = (getProfile().phoneCountryCode || "+91").replace(/\s+/g, "");
      value = value.replace(new RegExp(`^\\+?${code.replace(/\D/g, "")}[\\s-]*`), "").replace(/\s+/g, "");
      await setPhoneCountry(page, el, code);
      // No picker and the label asks for it: include the code in the number.
      if (/with (country|isd) code|incl(uding|\.)? (country|isd) code/i.test(label)) value = `${code}${value}`;
    }
    await el.click({ timeout: 3000 }).catch(() => {});
    await el.fill(value).catch(() => {});
    // Typeahead fields (city, college...): pick the suggestion that matches what was typed.
    const opt = page.locator('[role="option"]:visible').filter({ hasText: new RegExp(value.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") }).first();
    if (await opt.isVisible({ timeout: 1200 }).catch(() => false)) await opt.click().catch(() => {});
    else await page.keyboard.press("Tab").catch(() => {});
    await pause(200, 400);
  }

  // 3. Native dropdowns.
  const selects = page.locator("select:visible");
  for (let i = 0; i < (await selects.count()); i++) {
    const el = selects.nth(i);
    const opts = await el.locator("option").evaluateAll((os) => os.map((o) => ({ text: (o as HTMLOptionElement).text.trim(), value: (o as HTMLOptionElement).value, selected: (o as HTMLOptionElement).selected })));
    const placeholder = (t: string) => /^\W*(select|choose|please (select|choose)|none)\b/i.test(t) || /^\W*$/.test(t);
    const cur = opts.find((o) => o.selected);
    if (cur && cur.value && !placeholder(cur.text)) continue;
    if (!(await firstTry(el))) continue;
    const info = await fieldInfo(el);
    const real = opts.filter((o) => o.value && !placeholder(o.text)).map((o) => o.text);
    // No label at all (only "—Please select—"): the choices themselves say what's asked.
    const label = info.label || (real.length ? `Which of these applies to you: ${real.join(" / ")}?` : "");
    const required = info.required;
    const value = await ask(label, "select", real, required);
    if (value != null) await el.selectOption({ label: matchOption(value, real) ?? value }).catch(() => {});
  }

  // 4. Custom dropdowns (react-select and the like): open, read the options, pick one.
  const combos = page.locator('[role="combobox"]:visible');
  for (let i = 0; i < (await combos.count()); i++) {
    const el = combos.nth(i);
    if ((await el.evaluate((n) => n.tagName)) === "SELECT") continue;
    const hasValue = await el.evaluate((n) => {
      let a: Element | null = n;
      for (let k = 0; k < 4 && a; k++, a = a.parentElement)
        if (a.querySelector("[class*='singleValue' i], [class*='single-value' i], [class*='multiValue' i]")) return true;
      return false;
    });
    const editable = (await el.getAttribute("aria-readonly")) !== "true" && (await el.evaluate((n) => n.tagName)) === "INPUT";
    if (hasValue || (editable && (await isFilled(el)))) continue;
    if (!(await firstTry(el))) continue;
    const { label, required } = await fieldInfo(el);
    // react-select's own input is ~0px wide: open the visible box around it (or use the keyboard).
    const control = el.locator('xpath=ancestor::*[contains(@class,"control") or contains(@class,"Control")][1]');
    if (await control.isVisible().catch(() => false)) await control.click({ timeout: 3000 }).catch(() => {});
    else await el.click({ timeout: 3000 }).catch(async () => { await el.focus().catch(() => {}); await page.keyboard.press("ArrowDown").catch(() => {}); });
    await pause(500, 800);
    const optLoc = page.locator('[role="option"]:visible, [class*="__option" i]:visible, [class*="-option" i]:visible');
    const options = (await optLoc.allInnerTexts().catch(() => [] as string[])).map((t) => t.trim()).filter((t) => t && t.length < 120).slice(0, 80);
    if (!options.length) { await page.keyboard.press("Escape").catch(() => {}); continue; }
    const value = await ask(label, "select", options, required);
    const pick = value == null ? null : matchOption(value, options);
    if (pick) await optLoc.filter({ hasText: pick }).first().click().catch(() => {});
    else await page.keyboard.press("Escape").catch(() => {});
    await pause(300, 500);
  }
  } // passes

  // 5. Radio groups (by name).
  const radioNames = await page.locator('input[type="radio"]').evaluateAll((rs) => [...new Set(rs.map((r) => (r as HTMLInputElement).name).filter(Boolean))]);
  for (const name of radioNames) {
    const group = page.locator(`input[type="radio"][name="${name}"]`);
    if (await group.evaluateAll((rs) => rs.some((r) => (r as HTMLInputElement).checked))) continue;
    const info = await group.first().evaluate((first, nm) => {
      const all = [...document.querySelectorAll(`input[type="radio"][name="${CSS.escape(nm)}"]`)];
      let box: Element | null = first.parentElement;
      while (box && !all.every((r) => box!.contains(r))) box = box.parentElement;
      const optLabel = (r: Element) => {
        const id = r.getAttribute("id");
        return (((id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) || r.closest("label") || r.parentElement) as HTMLElement | null)?.innerText.trim() ?? "";
      };
      const options = all.map(optLabel);
      let q = "";
      for (let a: Element | null = box, k = 0; a && k < 4 && !q; a = a.parentElement, k++) {
        const l = a.querySelector("legend, [class*='label' i], label:not(:has(input))");
        if (l && !options.includes((l as HTMLElement).innerText.trim())) q = (l as HTMLElement).innerText.trim();
      }
      return { q: q.replace(/\*/g, "").trim(), options, required: /\*/.test(q) || all.some((r) => (r as HTMLInputElement).required) };
    }, name);
    const value = await ask(info.q, "radio", info.options, true);
    const pick = value == null ? null : matchOption(value, info.options);
    if (!pick) continue;
    const idx = info.options.indexOf(pick);
    await group.nth(idx).check({ force: true }).catch(() => {});
  }

  // 6. Checkboxes: consent ones are ticked; groups (multi-choice) are answered.
  const boxes = page.locator('input[type="checkbox"]');
  for (let i = 0; i < (await boxes.count()); i++) {
    const box = boxes.nth(i);
    if (await box.isChecked().catch(() => true)) continue;
    const text = await box.evaluate((el) => {
      const id = el.getAttribute("id");
      const l = (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) || el.closest("label") || el.parentElement;
      return ((l as HTMLElement | null)?.innerText ?? "").slice(0, 400);
    }).catch(() => "");
    if (/\b(i consent|i agree|agree to|consent to|acknowledge|privacy|terms|i declare|i confirm|accurate|true and correct)\b/i.test(text)
      && !/marketing|newsletter|promotional|job alerts|sms updates/i.test(text)) {
      await box.check({ force: true }).catch(() => {});
      answers.push({ question: text.slice(0, 120), answer: "checked", source: "consent" });
    }
  }
  // The same question can be met twice (two passes): ask you once.
  const seen = new Set<string>();
  unknowns.splice(0, unknowns.length, ...unknowns.filter((u) => !seen.has(u.question.toLowerCase()) && !!seen.add(u.question.toLowerCase())));
}

/** Phone boxes with a country picker beside them (flag + "+1"): make sure it says your code (+91). */
async function setPhoneCountry(page: Page, el: Locator, code: string) {
  const digits = code.replace(/\D/g, "");
  const shown = await el.evaluate((n) => {
    let a: Element | null = n.parentElement;
    for (let i = 0; i < 4 && a; i++, a = a.parentElement) {
      if (a.querySelectorAll('input[type="tel"], input[type="text"]').length > 1) break;
      const sel = a.querySelector("select");
      const t = (sel ? (sel as HTMLSelectElement).selectedOptions[0]?.text ?? "" : (a as HTMLElement).innerText) || "";
      const m = t.match(/\+\s?(\d{1,4})/);
      if (m) return { code: m[1], native: !!sel };
    }
    return null;
  }).catch(() => null);
  if (!shown || shown.code === digits) return;
  const box = el.locator("xpath=ancestor::*[.//select or .//*[contains(text(),'+')]][1]");
  if (shown.native) {
    const sel = box.locator("select").first();
    const label = await sel.locator("option").evaluateAll((os, d) => os.map((o) => (o as HTMLOptionElement).text)
      .find((t) => new RegExp(`\\+\\s?${d}\\b`).test(t) || /^\s*india\b/i.test(t)) ?? null, digits);
    if (label) await sel.selectOption({ label }).catch(() => {});
    return;
  }
  // Custom picker: open it, search "India" if there's a search box, pick the +91 entry.
  const trigger = box.locator('button, [role="combobox"], [aria-haspopup], [class*="flag" i], [class*="country" i]').first();
  if (!(await trigger.isVisible().catch(() => false))) return;
  await trigger.click({ timeout: 3000 }).catch(() => {});
  await pause(400, 700);
  const search = page.locator('input[type="search"]:visible, input[placeholder*="search" i]:visible').first();
  if (await search.isVisible().catch(() => false)) { await search.fill("India").catch(() => {}); await pause(400, 700); }
  const opt = page.locator('[role="option"]:visible, li:visible').filter({ hasText: new RegExp(`\\+\\s?${digits}\\b|^\\s*India\\b`) }).first();
  if (await opt.isVisible().catch(() => false)) await opt.click().catch(() => {});
  else await page.keyboard.press("Escape").catch(() => {});
  await pause(200, 400);
}

/** The first visible button/link whose text matches. */
async function button(page: Page, re: RegExp): Promise<Locator | null> {
  const loc = page.getByRole("button", { name: re }).or(page.getByRole("link", { name: re })).or(page.locator('input[type="submit"]:visible').filter({ hasText: re }));
  const n = await loc.count();
  for (let i = n - 1; i >= 0; i--) if (await loc.nth(i).isVisible().catch(() => false)) return loc.nth(i);
  const sub = page.locator('input[type="submit"]:visible, button[type="submit"]:visible').last();
  return re === SUBMIT_BTN && (await sub.isVisible().catch(() => false)) ? sub : null;
}

const formFieldCount = (page: Page) =>
  page.locator('input[type="email"]:visible, input[type="tel"]:visible, input[type="text"]:visible, input:not([type]):visible, textarea:visible, input[type="file"]').count();

const LIMIT_MS = 4 * 60_000;
type Steps = (opened: Page[], state: { url: string }) => Promise<ApplyResult>;

/** Runs one company-site application: at most 4 minutes; every tab opened from `page` is closed afterwards. */
async function withSiteTabs(page: Page, job: XJob, steps: Steps): Promise<ApplyResult> {
  const opened: Page[] = [];
  const state = { url: job.url };
  // Only tabs opened by this tab (other sites' workers share the browser).
  const onPage = (p: Page) => { p.opener().then((o) => { if (o === page) opened.push(p); }).catch(() => {}); };
  page.context().on("page", onPage);
  let timer: NodeJS.Timeout | undefined;
  try {
    const run = steps(opened, state);
    run.catch(() => {}); // after a timeout it may still fail on the closed tabs: ignore that
    const timeout = new Promise<ApplyResult>((res) => {
      timer = setTimeout(() => res(manual(job, state.url, "the company site took too long; it may need an account")), LIMIT_MS);
    });
    return await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
    page.context().off("page", onPage);
    for (const p of opened) await p.close().catch(() => {});
  }
}

const host = (u: string) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.hostname : ""; } catch { return ""; } };

/** A link that leaves `home`, or the target hidden in its redirect (?url=...). */
function outside(u: string | null | undefined, home: RegExp, base: string) {
  if (!u) return null;
  try {
    const x = new URL(u, base);
    if (!home.test(x.hostname)) return /^https?:$/.test(x.protocol) ? x.href : null;
    const inner = x.searchParams.get("url") ?? x.searchParams.get("redirectUrl") ?? x.searchParams.get("dest");
    return inner && /^https?:/.test(inner) && !home.test(new URL(inner).hostname) ? inner : null;
  } catch { return null; }
}

/** After clicking a job board's Apply: wait for the company site (new tab that starts blank, redirects, "You're leaving" pages). */
async function reachCompanySite(page: Page, opened: Page[], home: RegExp, base: string, href: string | null): Promise<Page> {
  let site: Page = page;
  for (let i = 0; i < 20; i++) {
    site = opened.at(-1) ?? page;
    const h = host(site.url());
    if (h && !home.test(h)) break;
    if (home.test(h) && (site !== page || i >= 3)) {
      const re = /^(continue|follow link|leave (linkedin|naukri)|go to (site|link)|proceed|visit (company )?(site|website))/i;
      const leave = site.getByRole("button", { name: re }).or(site.getByRole("link", { name: re })).first();
      if (await leave.isVisible().catch(() => false)) { await safeClick(leave); await pause(1500, 2500); continue; }
      const target = outside(site.url(), home, base) ?? (i >= 6 ? href : null);
      if (target) { await site.goto(target, { waitUntil: "domcontentloaded" }).catch(() => {}); continue; }
    }
    await pause(900, 1100);
  }
  await site.waitForLoadState("domcontentloaded").catch(() => {});
  await pause(2500, 4000);
  return site;
}

/** LinkedIn job whose Apply opens the company's site. */
export function applyExternal(page: Page, job: XJob): Promise<ApplyResult> {
  return withSiteTabs(page, job, async (opened, state) => {
    await page.goto(job.url, { waitUntil: "domcontentloaded" });
    await page.locator("h1").first().waitFor({ timeout: 15000 }).catch(() => {});
    await pause(1500, 2500);
    const liApply = page.locator("main").getByRole("button", { name: /^apply\b/i }).or(page.locator("main").getByRole("link", { name: /^apply\b/i }))
      .filter({ hasNotText: /easy apply/i }).first();
    if (!(await liApply.isVisible({ timeout: 5000 }).catch(() => false))) return { status: "skipped", reason: "No Apply button on LinkedIn", answers: [] };
    const home = /linkedin\.com$/;
    const href = outside(await liApply.getAttribute("href").catch(() => null), home, "https://www.linkedin.com");
    await safeClick(liApply);
    await pause(1500, 2500);
    // LinkedIn sometimes asks first ("Continue to apply" / share profile).
    const cont = page.locator('[role="dialog"]:visible').getByRole("button", { name: /continue|apply/i }).first();
    if (await cont.isVisible().catch(() => false)) await safeClick(cont);
    const site = await reachCompanySite(page, opened, home, "https://www.linkedin.com", href);
    return companySite(page, site, job, state, "LinkedIn");
  });
}

/** Naukri job with "Apply on company site". */
export function applyNaukriExternal(page: Page, job: XJob): Promise<ApplyResult> {
  return withSiteTabs(page, job, async (opened, state) => {
    await page.goto(job.url, { waitUntil: "domcontentloaded" });
    await page.locator("h1").first().waitFor({ timeout: 15000 }).catch(() => {});
    await pause(1200, 2000);
    if (await page.getByText(/no longer (available|accepting)|job (has )?(expired|been removed)/i).first().isVisible().catch(() => false))
      return { status: "skipped", reason: "Job no longer available", answers: [] };
    const btn = page.locator("#company-site-button:visible")
      .or(page.getByRole("button", { name: /apply on company (site|website)/i }))
      .or(page.getByRole("link", { name: /apply on company (site|website)/i }))
      .or(page.locator("#apply-button:visible")).first();
    if (!(await btn.isVisible({ timeout: 5000 }).catch(() => false))) return { status: "skipped", reason: "No Apply button on Naukri", answers: [] };
    const home = /naukri\.com$/;
    const href = outside(await btn.getAttribute("href").catch(() => null), home, "https://www.naukri.com");
    await safeClick(btn);
    await pause(1500, 2500);
    // Naukri may want you logged in before it reveals the company link.
    if (!opened.length && (await naukriLoginNeeded(page))) { await raiseNaukriLogin(page); return { status: "failed", reason: "Naukri login needed", answers: [] }; }
    const site = await reachCompanySite(page, opened, home, "https://www.naukri.com", href);
    return companySite(page, site, job, state, "Naukri");
  });
}

/** On the company's site: find the form, fill it, submit, confirm. */
async function companySite(page: Page, firstSite: Page, job: XJob, state: { url: string }, board: string): Promise<ApplyResult> {
  let site = firstSite;
  const answers: ApplyResult["answers"] = [];
  const siteUrl = site.url();
  state.url = siteUrl;
  const close = async () => { if (site !== page) await site.close().catch(() => {}); };
  const homeHost = board === "Naukri" ? /naukri\.com$/ : /linkedin\.com$/;
  if (!host(siteUrl) || homeHost.test(host(siteUrl))) {
    const shot = await screenshot(site, `ext-nosite-${job.id}`);
    const html = await saveHtml(site, `ext-nosite-${job.id}`);
    logEvent(`Company site: ${board}'s Apply stayed on ${siteUrl} for ${job.title} @ ${job.company}; page copy ${html}`, job.id, "warn");
    await close();
    return { status: "failed", reason: `${board}'s Apply didn't open the company site`, answers, screenshot: shot };
  }
  if (NO_SIGNUP.test(siteUrl)) { await close(); return manual(job, siteUrl, "the site needs an account"); }
  const row = get<{ location: string | null; description: string | null }>("SELECT location, description FROM jobs WHERE id = ?", job.id);
  const jobInfo = { title: job.title, company: job.company, location: row?.location ?? "", description: row?.description ?? "" };

  // 2. Company job page -> its own Apply button, until a form shows. Sign-in / sign-up pages on the way:
  // sign in with the saved account for this site, or create one (Settings -> Site accounts).
  let accountDone = false;
  for (let round = 0; round < 2; round++) {
    for (let hop = 0; hop < 3 && (await formFieldCount(site)) < 3; hop++) {
      const b = await button(site, APPLY_BTN);
      if (!b) break;
      const tab = site.context().waitForEvent("page", { timeout: 3000 }).catch(() => null);
      await safeClick(b);
      await pause(2500, 3500);
      const t = await tab;
      if (t) {
        // The form opens in another tab (e.g. the company's HR portal): carry on there.
        await t.waitForLoadState("domcontentloaded").catch(() => {});
        await pause(2000, 3000);
        await close();
        site = t;
        state.url = t.url();
      }
    }
    const wall = (await looksLikeAccountWall(site)) || (await site.getByText(ACCOUNT_TEXT).first().isVisible().catch(() => false));
    if (!wall || accountDone) break;
    const acc = await handleAccountWall(site, job, (p) => fillForm(p, job, jobInfo, [], []));
    if (!acc.ok) {
      const url = site.url();
      await close();
      if (acc.kind === "verify") {
        run("INSERT INTO action_items(job_id, kind, question) VALUES(?, 'verify', ?)", job.id,
          `New account on ${job.company}'s career site: ${acc.why}. Then click Done and the agent signs in and applies. Site: ${url}`);
        logEvent(`Company site for ${job.title} @ ${job.company}: account needs email verification; added to Action needed`, job.id, "warn");
        return { status: "action_needed", reason: "Verify the new site account's email", answers };
      }
      return manual(job, url, acc.why);
    }
    accountDone = true;
    await pause(2000, 3000);
  }
  if (await site.locator('input[type="password"]:visible').first().isVisible().catch(() => false)) {
    await close(); return manual(job, site.url(), "the site still asks to sign in");
  }
  if ((await formFieldCount(site)) < 3) {
    const html = await saveHtml(site, `ext-noform-${job.id}`);
    await close(); return manual(job, site.url(), `couldn't find the application form (page copy ${html})`);
  }

  // 3. Fill (and go through Next pages if any), then submit.
  for (let step = 0; step < 6; step++) {
    const unknowns: Unknown[] = [];
    await fillForm(site, job, jobInfo, answers, unknowns);
    if (unknowns.length) {
      const shot = await screenshot(site, `ext-q-${job.id}`);
      for (const u of unknowns)
        run("INSERT INTO action_items(job_id, kind, question, field_type, options_json, screenshot) VALUES(?, 'question', ?, ?, ?, ?)",
          job.id, u.question, u.fieldType, JSON.stringify(u.options), shot);
      await close();
      return { status: "action_needed", reason: `${unknowns.length} question(s) need your answer`, answers, screenshot: shot };
    }
    const submit = await button(site, SUBMIT_BTN);
    const next = submit ? null : await button(site, NEXT_BTN);
    if (next) { await safeClick(next); await pause(2000, 3000); continue; }
    if (!submit) break;
    await safeClick(submit);
    break;
  }

  // 4. Confirmation. If the form complains instead, fix what it can once (phone in +91 format, fields that only
  // appeared after Submit) and submit again.
  let done = false;
  for (let attempt = 0; attempt < 2 && !done; attempt++) {
    for (let i = 0; i < 20 && !done; i++) {
      await pause(500, 700);
      done = (await site.getByText(SENT).first().isVisible().catch(() => false)) || /thank|success|confirm|submitted|applied/i.test(new URL(site.url()).pathname);
    }
    if (done || attempt > 0) break;
    const body = await site.locator("body").innerText().catch(() => "");
    let changed = false;
    if (/(phone|mobile)[^.\n]{0,80}(\+\s?\d{1,3}\s?\d{6,}|country code|format)|(\+\s?\d{1,3}\s?\d{6,}|country code)[^.\n]{0,40}format/i.test(body)) {
      const p = getProfile();
      const full = `${(p.phoneCountryCode || "+91").replace(/\s+/g, "")} ${p.phone}`;
      const tels = site.locator('input[type="tel"]:visible');
      for (let k = 0; k < (await tels.count()); k++) { await tels.nth(k).fill(full).catch(() => {}); changed = true; }
      if (changed) logEvent(`Company form wanted the phone as ${full}; fixed and submitting again`, job.id);
    }
    const unknowns: Unknown[] = [];
    const before = answers.length;
    await fillForm(site, job, jobInfo, answers, unknowns);
    if (unknowns.length) {
      const shot = await screenshot(site, `ext-q-${job.id}`);
      for (const u of unknowns)
        run("INSERT INTO action_items(job_id, kind, question, field_type, options_json, screenshot) VALUES(?, 'question', ?, ?, ?, ?)",
          job.id, u.question, u.fieldType, JSON.stringify(u.options), shot);
      await close();
      return { status: "action_needed", reason: `${unknowns.length} question(s) need your answer`, answers, screenshot: shot };
    }
    if (!changed && answers.length === before) break; // nothing new to fix
    const again = await button(site, SUBMIT_BTN);
    if (!again) break;
    await safeClick(again);
  }
  const shot = await screenshot(site, `${done ? "ext-applied" : "ext-unsure"}-${job.id}`);
  if (done) { await close(); return { status: "applied", answers, screenshot: shot }; }

  const captcha = await site.locator('iframe[src*="recaptcha/api2/bframe"]:visible, iframe[src*="hcaptcha"]:visible').first().isVisible().catch(() => false);
  const errors = (await site.locator('[aria-invalid="true"]:visible').count()) > 0
    ? (await site.getByText(/required|invalid|please (enter|select|fill|upload)/i).allInnerTexts().catch(() => [] as string[])).filter((t) => t.length < 150).slice(0, 3)
    : [];
  const html = await saveHtml(site, `ext-unsure-${job.id}`);
  logEvent(`Company site: no confirmation after submit for ${job.title} @ ${job.company}${errors.length ? ` (errors: ${errors.join("; ")})` : ""}; page copy ${html}`, job.id, "warn");
  const url = site.url();
  await close();
  if (captcha) return manual(job, url, "the site asked for a captcha");
  return { status: "failed", reason: errors.length ? `Company form error: ${errors[0]}` : "Submitted on the company site but no confirmation seen", answers, screenshot: shot };
}
