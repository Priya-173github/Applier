import { kvGet, kvSet } from "./db";

export type Platform = "linkedin" | "indeed" | "hirist" | "wellfound" | "shine" | "naukri";

export interface Search {
  keywords: string;
  location: string;
  remoteOnly?: boolean;
}

export interface Settings {
  paused: boolean;
  /** Total applications per day = the sum of `siteTargets` over the ticked sites (computed, not stored). */
  dailyTarget: number;
  /** Applications per day on each site (job counts). */
  siteTargets: Record<Platform, number>;
  /** Share of the daily target per platform, in percent. Platforms not built yet are ignored. */
  platformSplit: Record<Platform, number>;
  /** Which sites the worker applies on (ticked in Settings). */
  enabledPlatforms: Platform[];
  minScore: number;
  /** Prefer fresh jobs with few applicants. */
  earlyApply: { enabled: boolean; maxPostedHours: number; maxApplicants: number };
  easyApplyOnly: boolean;
  /** LinkedIn and Naukri jobs whose Apply opens the company's site: fill and submit the form there too. */
  externalApply: boolean;
  /** Email used to create accounts on company career sites that require one. */
  accountEmail: string;
  /** Start each round with LinkedIn's own feeds (Recommended for you, Easy Apply jobs) before the searches. */
  generalFeeds: boolean;
  searches: Search[];
  excludeCompanies: string[];
  /** Companies you most want: searched on LinkedIn, ranked first, and allowed `topCompanyBonus` points below minScore.
   *  Their company-site jobs go to Action needed (with the link) instead of being skipped. */
  topCompanies: string[];
  topCompanyBonus: number;
  excludeTitleKeywords: string[];
  /** LinkedIn experience-level filter: only Entry level + Associate jobs. */
  entryLevelOnly: boolean;
  /** Skip (before scoring) jobs whose description asks for more than this many years. 0 = off. */
  maxYearsRequired: number;
  /** Wellfound filters (checked by the agent on each job page). */
  wellfound: { minSalaryInr: number; jobTypes: string[]; minCompanySize: number };
  /** Hirist: experience range sent to Hirist's own filter, and which listing pages to read. */
  hirist: { minExp: number; maxExp: number; pages: string[] };
  /** Shine: its experience filter value (fexp) and the searches to run. */
  shine: { fexp: number; keywords: string[] };
  /** Naukri: its experience filter (`experience=N` = jobs that accept N years) and the searches to run. */
  naukri: { experience: number; keywords: string[] };
  /** Cap every pause at 1 s and type near-instantly. Faster, but LinkedIn is more likely to flag it. */
  fastMode: boolean;
  delaySeconds: { min: number; max: number };
  headless: boolean;
  scoringModel: string;
  answerModel: string;
}

export const DEFAULT_SETTINGS: Settings = {
  paused: true,
  dailyTarget: 30,
  siteTargets: { linkedin: 10, indeed: 0, hirist: 10, wellfound: 10, shine: 10, naukri: 10 },
  platformSplit: { linkedin: 100, indeed: 0, hirist: 0, wellfound: 0, shine: 0, naukri: 0 },
  enabledPlatforms: ["linkedin", "wellfound", "hirist", "shine", "naukri"],
  naukri: {
    experience: 2,
    keywords: ["Flutter Developer", "React Native Developer", "Mobile App Developer", "Android Developer", "Full Stack Developer", "Python Developer", "FastAPI Developer", "Backend Developer", "Node JS Developer", "Software Engineer"],
  },
  shine: {
    fexp: 2,
    keywords: ["Flutter Developer", "React Native Developer", "Mobile App Developer", "Android Developer", "Full Stack Developer", "Python Developer", "FastAPI Developer", "Backend Developer", "Node JS Developer", "Software Engineer"],
  },
  minScore: 60,
  earlyApply: { enabled: true, maxPostedHours: 72, maxApplicants: 100 },
  easyApplyOnly: true,
  externalApply: false,
  accountEmail: "paripriya173@gmail.com",
  generalFeeds: true,
  searches: [{ keywords: "Software Engineer", location: "India" }],
  excludeCompanies: [],
  topCompanies: ["Amazon", "Microsoft", "Google", "Flipkart", "Swiggy", "Zomato", "PhonePe", "Razorpay", "Paytm", "CRED", "Meesho", "Atlassian", "Adobe"],
  topCompanyBonus: 10,
  excludeTitleKeywords: ["intern", "principal", "director"],
  entryLevelOnly: true,
  maxYearsRequired: 3,
  fastMode: false,
  wellfound: { minSalaryInr: 1_000_000, jobTypes: ["full time", "cofounder"], minCompanySize: 51 },
  hirist: {
    minExp: 1,
    maxExp: 3,
    pages: [
      "jobfeed", "c/mobile-applications-jobs", "k/flutter-jobs", "k/react-native-jobs", "k/android-jobs",
      "c/full-stack-jobs", "k/python-jobs", "k/fastapi-jobs", "k/nodejs-jobs", "c/backend-development-jobs", "c/frontend-development-jobs",
    ],
  },
  delaySeconds: { min: 40, max: 110 },
  headless: false,
  scoringModel: "claude-haiku-5-5",
  answerModel: "claude-sonnet-5-5",
};

export interface Profile {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  phoneCountryCode: string;
  city: string;
  country: string;
  linkedinUrl: string;
  githubUrl: string;
  portfolioUrl: string;
  totalExperienceYears: number;
  currentTitle: string;
  currentCompany: string;
  currentCtc: string;
  expectedCtc: string;
  noticePeriodDays: number | null;
  /** "yes" | "no" | "" (unknown) */
  willingToRelocate: string;
  workAuthorization: string;
  needsSponsorship: boolean;
  highestEducation: string;
  /** Free text: anything else the agent may state as fact (skills with years, preferences...). */
  facts: string;
  /** Plain-text resume, used for scoring and answering. */
  resumeText: string;
  /** Absolute path to the resume PDF uploaded through the panel. */
  resumePath: string;
}

export const DEFAULT_PROFILE: Profile = {
  firstName: "", lastName: "", email: "", phone: "", phoneCountryCode: "+91",
  city: "", country: "India", linkedinUrl: "", githubUrl: "", portfolioUrl: "",
  totalExperienceYears: 0, currentTitle: "", currentCompany: "",
  currentCtc: "", expectedCtc: "", noticePeriodDays: null, willingToRelocate: "",
  workAuthorization: "Authorized to work in India", needsSponsorship: false,
  highestEducation: "", facts: "", resumeText: "", resumePath: "",
};

export const getSettings = (): Settings => {
  const saved = kvGet<Partial<Settings>>("settings", {});
  const s: Settings = { ...DEFAULT_SETTINGS, ...saved };
  // Older settings stored a % split; the numbers typed there were meant as jobs per site.
  if (!saved.siteTargets && saved.platformSplit) s.siteTargets = { ...DEFAULT_SETTINGS.siteTargets, ...saved.platformSplit };
  const on = s.enabledPlatforms ?? ["linkedin", "wellfound", "hirist", "shine", "naukri"];
  s.dailyTarget = on.reduce((n, p) => n + (s.siteTargets[p] ?? 0), 0);
  return s;
};
export const saveSettings = (s: Partial<Settings>) => kvSet("settings", { ...getSettings(), ...s });
/** True when the company is on your Top companies list ("Amazon" matches "Amazon Development Centre India"). */
export function isTopCompany(company: string, s: Settings): boolean {
  const c = ` ${company.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  return (s.topCompanies ?? []).some((t) => {
    const k = t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return !!k && c.includes(` ${k} `);
  });
}
export const getProfile = (): Profile => ({ ...DEFAULT_PROFILE, ...kvGet<Partial<Profile>>("profile", {}) });
export const saveProfile = (p: Partial<Profile>) => kvSet("profile", { ...getProfile(), ...p });

export interface WorkerStatus {
  state: "idle" | "discovering" | "scoring" | "applying" | "sleeping" | "paused" | "blocked" | "done";
  detail: string;
  heartbeat: string;
}
export const getWorkerStatus = () => kvGet<WorkerStatus | null>("worker_status", null);
/** Latest status overall, plus one per site (sites run in parallel). */
export const setWorkerStatus = (state: WorkerStatus["state"], detail = "", platform?: Platform) => {
  const st = { state, detail, heartbeat: new Date().toISOString() };
  kvSet("worker_status", st);
  if (platform) kvSet(`worker_status:${platform}`, st);
};
export const getPlatformStatus = (platform: Platform) => kvGet<WorkerStatus | null>(`worker_status:${platform}`, null);
