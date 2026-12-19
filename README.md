# Sightline

**Docs:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (how the app is put together) · [docs/BACKEND.md](docs/BACKEND.md) (backend functionality reference).

Property walkthrough snagging, automated. Drop in a walkthrough video and Sightline finds defects (snags) using OpenAI `gpt-6.3-astra` video understanding, streams them in as timestamped findings beside the player, verifies each finding with a cheap second-pass confidence check, lets you add your own snags manually, and exports everything as a printable report.

![Analysis view with findings](docs/screenshots/02-analysis-findings.jpg)

## Requirements & setup

- ffmpeg
- [uv](https://docs.astral.sh/uv/) (backend, Python)
- Node.js (frontend)

Put your API key in a `.env` file at the repo root:

```
OPENAI_API_KEY=sk-...
```

Then install the frontend dependencies:

```sh
cd frontend && npm install
```

## Quick start

**Prod mode** — build the frontend once, the backend serves it:

```sh
cd frontend && npm run build
cd backend && uv run uvicorn app:app --port 8000
```

Open http://localhost:8000.

**Dev mode** — run the backend as above, plus in a second terminal:

```sh
cd frontend && npm run dev
```

Open http://localhost:5173 (Vite proxies API calls to :8000).

## Demo — step by step

### 1. Add a video

The library view lists your videos. Drag a file onto the page or click to browse; files dropped straight into `data/` are also picked up on startup.

![Library view](docs/screenshots/01-library.jpg)
*The library: one card per video, with thumbnail and duration.*

### 2. Run the analysis

You choose the mode in a modal, either when you upload (**Upload & analyse** starts the analysis as soon as each file lands; **Upload only** skips it) or later via the **Analyse** button on the video screen (re-analysing warns you that AI findings will be replaced):

- **Auto** (default, recommended) — picks the best strategy for the video length: windowed above 120 seconds, a single direct pass otherwise.
- **Windowed** — 90-second windows with 15 seconds of overlap, analysed concurrently, with results merged in as each window finishes.

(A single-pass *direct* mode still exists in the API; Auto selects it for short videos.)

Progress and findings stream in live while the analysis runs. When all windows are merged, a quick **confidence verification** pass re-checks every AI finding against frames from its own clip (see [How it works](#how-it-works)).

### 3. Review findings

Each finding shows a severity dot, category, and time range. Click a row to expand its description, reasoning, location, and confidence — the video seeks to that moment.

Findings whose verified confidence falls below 0.6 are flagged for human review: a violet outline and a **Check · N%** tag mark them in the list, a **Needs check** filter chip isolates them, and the sort menu's **By confidence** puts the least trustworthy first — so you know exactly which snags to eyeball, edit, or delete.

Once you've looked at a flagged snag, tick it (the small checkbox on the card) to record that it's been checked — the tag and outline disappear, and the tick survives reloads. **Mark all as checked** (next to the filter chips, behind a confirmation) signs off every flagged snag at once. Re-running verification clears ticks on re-scored findings, since a new score invalidates an old sign-off.

![Findings column](docs/screenshots/02-analysis-findings.jpg)
*Findings sorted by time; the expanded row seeks the player to the snag.*

### 4. Add a manual snag

Spotted something the model missed? **+ Add snag** opens an inline form with the start time prefilled from the player position. Manual snags carry a "Manual" chip, survive re-analysis, and can be deleted from their expanded card.

![Add snag form](docs/screenshots/03-add-snag-form.jpg)
*The inline form — start time taken from wherever the video is paused.*

![Manual finding in the list](docs/screenshots/04-manual-finding.jpg)
*A manual snag sits alongside AI findings, marked with its chip.*

### 5. Export the snag report

The **Report** button opens a self-contained HTML report — a frame snapshot per finding, AI and manual alike — ready to print to PDF from the browser.

The report won't build while flagged snags remain unchecked: clicking Report then shows a "Snags need checking" prompt (with a mark-all shortcut), and the report endpoint itself returns 409 until every low-confidence snag is ticked — so a report always reflects findings a human has signed off.

![Report summary](docs/screenshots/05-report-summary.jpg)
*Report header and summary table.*

![Report detail](docs/screenshots/06-report-detail.jpg)
*One section per finding with its frame snapshot.*

## How it works

The backend calls OpenAI `gpt-6.3-astra` through the Responses API with the server-side `video_read` tool. Each video is uploaded once via the Files API and reused across analyses. The model returns structured JSON findings; in windowed mode, overlapping windows are merged heuristically (same category + near-touching time ranges). Everything lives on disk under `data/videos/<id>/` — `meta.json`, `analysis.json`, `manual.json`, and `frames/` for report snapshots.

After the merge, a **confidence verification pass** scores every AI finding independently: ffmpeg samples up to 4 frames from the finding's own time range, and one OpenAI **Decisions API** call (`gpt-6-luna`, one predicate question per finding) returns the probability that the described defect is actually visible in those frames. That probability replaces the model's self-reported confidence (`verified: true` in the data); findings scoring under 0.6 are flagged until a human ticks them as checked (`reviewed: true`), and the report is gated on those ticks. The verifier is deliberately strict — it sees only the finding's title, location, and description (no severity or reasoning, to avoid anchoring) and is told the defect "must be visible in the pixels". A verification failure never fails the analysis, and `SIGHTLINE_VERIFY=0` turns the pass off. `POST /api/videos/{id}/verify` re-scores an already-analysed video without re-running the analysis.

## Costs

Rough guide for the 4-minute sample: ~$0.40 direct, ~$0.85 windowed (overlap re-analyses some footage). The confidence verification pass adds ~$0.001 per video (a tenth of a cent — Decisions API input is $0.10/1M tokens and its output is free). Costs are tracked per analysis in `analysis.json` (`usage.est_cost_usd`).
