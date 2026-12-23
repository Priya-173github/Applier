/**
 * Import a skills CSV (columns: Main skill, Years of experience, Category) into the profile.
 *   npm run import-skills -- Job_search_profile.csv
 * Skills with years become Answer bank entries ("How many years of experience do you have with X?").
 * Re-run any time after editing the CSV.
 */
import fs from "node:fs";
import { getProfile, saveProfile } from "../lib/config";
import { saveAnswer } from "../lib/answers";

const file = process.argv[2] ?? "Job_search_profile.csv";
const rows = fs.readFileSync(file, "utf8").split(/\r?\n/).slice(1)
  .map((l) => l.split(",").map((c) => c.trim()))
  .filter(([skill]) => skill);

const byCat = new Map<string, string[]>();
let withYears = 0;
for (const [skill, years = "", category = "Other"] of rows) {
  const y = years.replace(/[^\d.]/g, "");
  const line = y ? `${skill}: ${y} years` : `${skill}: years not given`;
  byCat.set(category, [...(byCat.get(category) ?? []), line]);
  if (y) {
    saveAnswer(`How many years of experience do you have with ${skill}?`, String(Math.floor(Number(y))));
    withYears++;
  }
}

const START = "## Skills (imported)";
const END = "## End skills";
const section = [START, ...[...byCat].map(([c, ls]) => `${c}:\n${ls.map((l) => `- ${l}`).join("\n")}`), END].join("\n");
const facts = getProfile().facts;
const rest = facts.includes(START) ? facts.slice(0, facts.indexOf(START)) + facts.slice(facts.indexOf(END) + END.length) : facts;
saveProfile({ facts: `${rest.trim()}\n\n${section}`.trim() });
console.log(`Imported ${rows.length} skills (${withYears} with years of experience).`);
