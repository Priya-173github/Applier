/**
 * Company career sites that need an account (Workday, Taleo, SuccessFactors, iCIMS...).
 * The first time: create one with your account email and a new strong password, and save it
 * (Settings -> Site accounts shows them). Next time: sign in with the saved one.
 * The password is never written to the log.
 */
import crypto from "node:crypto";
import type { Locator, Page } from "playwright";
import { all, get, logEvent, run } from "../../lib/db";
import { getSettings } from "../../lib/config";
import { pause, safeClick, screenshot } from "../browser";

export type SiteAccount = {
  id: number; host: string; company: string | null; url: string | null; email: string; password: string;
  status: "creating" | "active" | "needs_verification" | "exists" | "failed"; note: string | null;
};

/** One account per career site (Workday: one per company's site). */
export const accountKey = (url: string) => {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
};

export const getAccount = (key: string) => get<SiteAccount>("SELECT * FROM site_accounts WHERE host = ?", key);
export const listAccounts = () => all<SiteAccount & { created_at: string; updated_at: string }>("SELECT * FROM site_accounts ORDER BY updated_at DESC");

function setAccount(key: string, a: Partial<SiteAccount>) {
  const cur = getAccount(key);
  if (!cur) {
    run("INSERT INTO site_accounts(host, company, url, email, password, status, note) VALUES(?, ?, ?, ?, ?, ?, ?)",
      key, a.company ?? null, a.url ?? null, a.email!, a.password!, a.status ?? "creating", a.note ?? null);
  } else {
    run(`UPDATE site_accounts SET company = coalesce(?, company), url = coalesce(?, url), email = coalesce(?, email), password = coalesce(?, password),
      status = coalesce(?, status), note = ?, updated_at = datetime('now') WHERE host = ?`,
      a.company ?? null, a.url ?? null, a.email ?? null, a.password ?? null, a.status ?? null, a.note ?? null, key);
  }
}

/** 16 characters with upper and lower case letters, digits and symbols (meets Workday/Taleo rules). */
export function newPassword() {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "!@#$%&*?"];
  const all = sets.join("");
  const chars = sets.map((s) => s[crypto.randomInt(s.length)]);
  while (chars.length < 16) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join("");
}

const CREATE_LINK = /^(create (an |new |your )?account|sign ?up|register( now)?|new user\??|join( now)?|create profile|don'?t have an account\?? ?(sign up|create one|register)?)$/i;
const CREATE_SUBMIT = /^(create (an |my )?account|sign ?up|register|create profile|submit|continue|next)$/i;
const SIGNIN_LINK = /^(sign ?in|log ?in|already have an account\?? ?(sign ?in|log ?in)?)$/i;
const SIGNIN_SUBMIT = /^(sign ?in|log ?in|continue|next|submit)$/i;
const VERIFY = /verify your (email|account)|verification (email|link|code)|confirm your email|check your (email|inbox)|activation (email|link)|we('ve| have) sent (you )?(an? )?(email|link|code)|enter the (code|otp)/i;
const EXISTS = /already (exists|registered|in use|have an account)|account with this email|email (is )?(already )?(taken|registered|in use)/i;
const BAD_LOGIN = /incorrect|invalid (email|password|credentials|username)|wrong password|couldn'?t sign you in|login failed|does not match/i;

async function visible(page: Page, re: RegExp): Promise<Locator | null> {
  const loc = page.getByRole("button", { name: re }).or(page.getByRole("link", { name: re }))
    .or(page.locator("[data-automation-id]").filter({ hasText: re }));
  for (let i = 0; i < Math.min(await loc.count(), 12); i++) if (await loc.nth(i).isVisible().catch(() => false)) return loc.nth(i);
  return null;
}

const emailFields = (page: Page) => page.locator(
  'input[type="email"]:visible, input[autocomplete="username"]:visible, input[autocomplete="email"]:visible, input[name*="email" i]:visible, input[id*="email" i]:visible, input[name*="user" i]:visible, input[id*="user" i]:visible',
);
const emailField = (page: Page) => emailFields(page).first();

export const looksLikeAccountWall = async (page: Page) =>
  (await page.locator('input[type="password"]:visible').first().isVisible().catch(() => false))
  || !!(await visible(page, CREATE_LINK)) && !!(await visible(page, SIGNIN_LINK));

async function fillCredentials(page: Page, email: string, password: string, submit: RegExp) {
  // Every email box (sign-up forms often have "Email" and "Confirm email").
  const es = emailFields(page);
  for (let i = 0; i < (await es.count()); i++) { await es.nth(i).fill(email).catch(() => {}); await pause(300, 600); }
  // Some sites ask for the email first, then the password on the next screen.
  if (!(await page.locator('input[type="password"]:visible').first().isVisible().catch(() => false))) {
    const next = await visible(page, /^(next|continue)$/i);
    if (next) { await safeClick(next); await pause(2000, 3000); }
  }
  const pws = page.locator('input[type="password"]:visible');
  for (let i = 0; i < (await pws.count()); i++) { await pws.nth(i).fill(password).catch(() => {}); await pause(200, 400); }
}

async function outcome(page: Page) {
  for (let i = 0; i < 12; i++) {
    await pause(600, 900);
    const text = await page.locator("body").innerText().catch(() => "");
    if (VERIFY.test(text)) return "verify";
    if (EXISTS.test(text)) return "exists";
    if (BAD_LOGIN.test(text)) return "bad";
  }
  const captcha = await page.locator('iframe[src*="recaptcha/api2/bframe"]:visible, iframe[src*="hcaptcha"]:visible').first().isVisible().catch(() => false);
  if (captcha) return "captcha";
  return (await page.locator('input[type="password"]:visible').first().isVisible().catch(() => false)) ? "stuck" : "ok";
}

type Fill = (page: Page) => Promise<void>;
export type AccountResult = { ok: true } | { ok: false; why: string; kind: "verify" | "manual" };

/** On a sign-in / sign-up page: sign in with the saved account, or create one. */
export async function handleAccountWall(site: Page, job: { id: number; company: string }, fillOthers: Fill): Promise<AccountResult> {
  const key = accountKey(site.url());
  const saved = getAccount(key);
  const email = saved?.email ?? getSettings().accountEmail;
  if (!email) return { ok: false, kind: "manual", why: "the site needs an account (set the account email in Settings)" };

  // 1. Saved account: sign in.
  if (saved && saved.status !== "failed") {
    if (!(await site.locator('input[type="password"]:visible').first().isVisible().catch(() => false))) {
      const link = await visible(site, SIGNIN_LINK);
      if (link) { await safeClick(link); await pause(2000, 3000); }
    }
    await fillCredentials(site, saved.email, saved.password, SIGNIN_SUBMIT);
    const go = await visible(site, SIGNIN_SUBMIT);
    if (go) await safeClick(go); else await site.keyboard.press("Enter").catch(() => {});
    const r = await outcome(site);
    if (r === "ok") {
      if (saved.status !== "active") setAccount(key, { status: "active", note: null });
      logEvent(`Signed in to ${job.company}'s career site (${key}) with the saved account`, job.id);
      return { ok: true };
    }
    if (r === "verify") {
      setAccount(key, { status: "needs_verification", note: "Verify the email the site sent, then click Done in Action needed" });
      return { ok: false, kind: "verify", why: `verify the account email (${saved.email}) for ${job.company}'s site` };
    }
    setAccount(key, { note: r === "bad" ? "Sign-in failed: the saved password was rejected. Fix it here." : `Sign-in didn't finish (${r})` });
    return { ok: false, kind: "manual", why: r === "bad" ? "the saved password for this site was rejected (fix it in Site accounts)" : `couldn't sign in (${r})` };
  }

  // 2. No account yet: create one.
  if ((await site.locator('input[type="password"]:visible').count()) < 2) {
    const link = await visible(site, CREATE_LINK);
    if (link) { await safeClick(link); await pause(2500, 3500); }
  }
  if (!(await site.locator('input[type="password"]:visible').first().isVisible().catch(() => false))
    && !(await emailField(site).isVisible().catch(() => false))) {
    return { ok: false, kind: "manual", why: "the site needs an account and its sign-up form wasn't found" };
  }
  const password = newPassword();
  // Saved before submitting, so the password is never lost even if the next step fails.
  setAccount(key, { company: job.company, url: site.url(), email, password, status: "creating" });
  await fillCredentials(site, email, password, CREATE_SUBMIT);
  await fillOthers(site); // name, phone, consent boxes...
  const go = await visible(site, CREATE_SUBMIT);
  if (go) await safeClick(go); else await site.keyboard.press("Enter").catch(() => {});
  const r = await outcome(site);
  await screenshot(site, `account-${job.id}`).catch(() => {});
  if (r === "ok") {
    setAccount(key, { status: "active", note: null });
    logEvent(`Created an account on ${job.company}'s career site (${key}) with ${email}; saved in Site accounts`, job.id);
    return { ok: true };
  }
  if (r === "verify") {
    setAccount(key, { status: "needs_verification", note: "Verify the email the site sent, then click Done in Action needed" });
    logEvent(`Created an account on ${job.company}'s career site (${key}); it needs email verification`, job.id, "warn");
    return { ok: false, kind: "verify", why: `open the verification email sent to ${email} by ${job.company}'s career site and click its link` };
  }
  if (r === "exists") {
    setAccount(key, { status: "exists", note: "An account with this email already exists here; put its password in Site accounts (or reset it on the site)" });
    return { ok: false, kind: "manual", why: `an account for ${email} already exists on this site (add its password in Site accounts)` };
  }
  setAccount(key, { status: "failed", note: r === "captcha" ? "Sign-up asked for a captcha" : "Sign-up didn't finish" });
  return { ok: false, kind: "manual", why: r === "captcha" ? "sign-up asked for a captcha" : "couldn't finish creating an account" };
}
