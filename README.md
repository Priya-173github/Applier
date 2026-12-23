# Applier

A personal job-application agent with a panel you can use from your phone or the web.

**Built so far (P0 + P1):** LinkedIn Easy Apply from start to finish: search, Claude match scoring, a daily target, early-apply priority, form filling, an Answer bank, and an Action needed queue.
**Next:** Indeed, Hirist and Wellfound (P2), external company sites and ATS such as Workday, Greenhouse and Lever (P3), then Gmail tracking and phone alerts (P4).

## Setup (once)

```bash
npm install
cp .env.example .env.local     # add ANTHROPIC_API_KEY (and optionally PANEL_PASSWORD)
npm run login -- linkedin      # Chrome opens: log in to LinkedIn yourself, then close the window
```

## Run

Two terminals:

```bash
npm run dev       # panel at http://localhost:3100
npm run worker    # the agent (opens its own Chrome window)
```

Then in the panel:
1. **Profile**: fill in your details and upload your resume PDF. Its text is extracted automatically.
2. **Settings**: set searches, daily target, minimum match score and early-apply limits.
3. **Today**: press **Start applying**.

## How it works

`search → score (Claude Haiku) → queue by score, with a boost for fresh postings with few applicants → Easy Apply → confirmation screenshot`

Every form question is answered in this order:
1. the **Answer bank** (your saved answers; similar wording also matches),
2. your **Profile**,
3. **Claude**, which may use only facts from your profile, resume and saved answers.

If none of these can answer it, the application stops and the question appears in **Action needed**. Your answer is saved, every job waiting on that question goes back in the queue, and the question is never asked again.

## Phone access

- On the same Wi-Fi: open `http://<your-mac's-ip>:3100`.
- Anywhere: install [Tailscale](https://tailscale.com) on your Mac and phone, then open `http://<mac-name>:3100`. Set `PANEL_PASSWORD` too.
- Use "Add to Home Screen" to get an app icon.

Your Mac must be awake while the worker runs. `caffeinate -i npm run worker` keeps it awake.

## Safety

- Applies only inside your working hours, with random 40–110 s gaps between applications.
- Stops for the day when LinkedIn shows its own Easy Apply limit.
- If LinkedIn logs you out or shows a security check, the agent stops and adds a login item in Action needed. Log in inside the agent's Chrome window.
- Everything stays local in `.data/`: the database, browser session, resume and screenshots.
