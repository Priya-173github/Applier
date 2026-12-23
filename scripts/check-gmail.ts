/** Tests the Gmail connection and reads recent job emails once.  npm run check-gmail */
import fs from "node:fs";
if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
else if (fs.existsSync(".env")) process.loadEnvFile(".env");
const { checkInbox, gmailConfigured } = await import("../lib/inbox");
const { all } = await import("../lib/db");
if (!gmailConfigured()) {
  console.error("Add GMAIL_USER and GMAIL_APP_PASSWORD to .env first.");
  process.exit(1);
}
console.log(`Connecting to ${process.env.GMAIL_USER} ...`);
try {
  const n = await checkInbox();
  console.log(`Connected. Read ${n} job-related email(s).`);
  for (const e of all<{ kind: string; company: string; subject: string }>("SELECT kind, company, subject FROM emails ORDER BY id DESC LIMIT 10"))
    console.log(`  [${e.kind}] ${e.company || "-"}: ${e.subject}`);
} catch (e) {
  const msg = (e as Error).message + " " + JSON.stringify((e as { responseText?: string }).responseText ?? "");
  console.error("Failed:", msg);
  if (/AUTHENTICATIONFAILED|Invalid credentials|Application-specific password/i.test(msg))
    console.error("Gmail rejected the login. Use an app password (not your normal password) and check IMAP is on.");
  process.exit(1);
}
