/** Verifies the AI key works: lists Gemini models (if Gemini) and scores one sample job.  npm run check-llm */
import fs from "node:fs";
if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
else if (fs.existsSync(".env")) process.loadEnvFile(".env");
const { provider, modelFor, scoreJob } = await import("../lib/llm");
const { getProfile, getSettings } = await import("../lib/config");

const prov = provider();
console.log(`Provider: ${prov}`);
if (prov === "gemini") {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(process.env.GEMINI_API_KEY ?? "")}`);
  const json = (await res.json()) as any;
  if (!res.ok) { console.error("Key rejected:", json?.error?.message); process.exit(1); }
  const names = (json.models ?? [])
    .filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
    .map((m: any) => String(m.name).replace("models/", ""))
    .filter((n: string) => n.startsWith("gemini"));
  console.log("Models your key can use:\n  " + names.join("\n  "));
}
const s = getSettings();
const model = modelFor("scoring", s.scoringModel);
console.log(`\nTest scoring with ${model} ...`);
const r = await scoreJob(model, getProfile(), {
  title: "Flutter Developer", company: "Sample Co", location: "Hyderabad, India",
  description: "We need a Flutter developer with 1-3 years of experience, Dart, REST APIs, Firebase. FastAPI is a plus.",
});
console.log(r);
console.log(`\nOK. Answers will use: ${modelFor("answer", s.answerModel)}`);
