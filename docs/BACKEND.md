# Sightline — Backend Reference

Functionality reference for `backend/`. For the big picture and request flows,
see [ARCHITECTURE.md](ARCHITECTURE.md); for setup and usage, the
[README](../README.md).

The backend is a single FastAPI app (`app.py`) plus seven support modules. Run it
with `uv run uvicorn app:app --port 8000` from `backend/`. Dependencies:
fastapi, openai, python-dotenv, python-multipart, uvicorn (`pyproject.toml`,
Python ≥ 3.12). `OPENAI_API_KEY` is loaded from the repo-root `.env` at startup.

## File-by-file guide

### `app.py` — HTTP layer

All endpoints, request/response Pydantic models, task registry, logging setup.
Holds the module-level `tasks: dict[str, asyncio.Task]` mapping video id →
running analysis *or verification* task; a done-callback removes each entry
when its task finishes (only if the slot still holds that same task), so
completed runs don't accumulate. `RUNNING_STATUSES =
{"pending", "uploading", "analyzing", "merging", "verifying"}` is the single
definition of "running" used by `analysis_running()` — so the 409 guards on
model-finding mutations also cover the verification stage.

**`SIGHTLINE_MAX_UPLOAD_MB`** (env var, read per request via
`max_upload_mb()`): the upload size cap in MB. Default 500 (matches the
OpenAI Files API limit); anything that isn't a positive integer logs a
warning and falls back to 500. Enforced in `upload_video` while the file
streams to disk — bytes are counted as each 1 MB chunk is written and the
request aborts with **413** (`"File is <n> MB — the limit is <limit> MB"`)
as soon as the limit is exceeded, so nothing is buffered in memory; a known
`UploadFile.size` is rejected up front before any copying. The current limit
is returned as `max_upload_mb` in `GET /api/videos` so the frontend can
pre-check file sizes and show the limit in the upload tile. Every failure
path (oversize, probe rejection, unexpected exception) removes the partial
temp file via `try/finally`.

| Function | What it does |
|---|---|
| `setup_logging()` | `logging.basicConfig` at `LOG_LEVEL` env (default INFO) |
| `lifespan(app)` | Startup: load `.env`, configure logging, `store.migrate_loose_files()` |
| `get_meta_or_404(video_id) -> VideoMeta` | Shared meta lookup; raises HTTP 404 |
| `to_info(meta) -> VideoInfo` | Meta + current analysis status, for list/upload responses |
| `analysis_running(video_id) -> bool` | True only if disk status is running **and** a live task exists (survives crashes leaving stale statuses) |
| `needs_check(f) -> bool` | `source == "model" and confidence < LOW_CONFIDENCE and not reviewed` — the one definition of "a human should look at this", used by `mark_all_reviewed` and the report gate |
| plus one handler per endpoint | see API reference below |

### `models.py` — shared Pydantic models

`Category` (10-value `Literal`), `Severity` (`low/medium/high`), `Finding`,
`Progress`, `Usage`, `Analysis`, `VideoMeta`, `VideoInfo`. No logic. The
frontend duplicates these shapes in `frontend/src/api.ts` — keep them in sync
by hand. `Finding.verified` (default `False`, so old sidecars still parse) is
`True` once the finding's `confidence` came from the verification pass rather
than the model's self-estimate. `Finding.reviewed` (default `False`, old
sidecars fine) is `True` once a human has ticked the snag as checked in the
UI; the verification pass resets it on every finding it re-scores, because a
new score invalidates an earlier sign-off. `LOW_CONFIDENCE = 0.6` lives here
(mirrored by hand in `frontend/src/api.ts`): a model finding below it that
isn't `reviewed` "needs check" (`app.needs_check`), which drives the UI flags
and the report gate. `Analysis.status` includes `"verifying"`, which sits
between `"merging"` and `"done"`.

### `store.py` — disk layout and persistence

Everything under `data/videos/<id>/`. The only module that knows file paths.
`FFPROBE`/`FFMPEG` are hardcoded Homebrew paths (`/opt/homebrew/bin/...`).
All JSON sidecar writes (`meta.json`, `analysis.json`, `manual.json`) are
atomic: temp file in the same directory + `os.replace`, so the 2 s poll can
never read a partially written file. The store functions themselves are sync;
async callers (the analysis pipeline, the async endpoints) wrap writes and
`delete_video` in `asyncio.to_thread` so disk I/O never blocks the event loop.

| Function | What it does |
|---|---|
| `probe(path) -> (duration_s, width, height)` | ffprobe JSON probe; raises `ProbeError` if not a video |
| `video_path(video_id) -> Path` | `.../source.<ext>` (reads meta for the ext) |
| `thumb_path(video_id) -> Path` | `.../thumb.jpg` |
| `frame_path(video_id, finding_id) -> Path` | `.../frames/<finding_id>.jpg`, creates `frames/` |
| `get_meta(video_id)` / `save_meta(meta)` | read/write `meta.json` |
| `list_videos() -> list[VideoMeta]` | every dir with a `meta.json`, newest first |
| `read_analysis(video_id) -> Analysis \| None` / `write_analysis(...)` | read/write `analysis.json` |
| `read_manual(video_id) -> list[Finding]` / `write_manual(...)` | read/write `manual.json` |
| `generate_thumb(video_id, duration_s) -> bool` | ffmpeg frame at `min(1.0, duration/2)` s (safe for sub-1 s videos), 480px wide, written to `thumb.jpg`; logs and returns False on failure |
| `create_video(upload_name, src_path) -> VideoMeta` | probe, mint 8-hex id, move file into layout, write meta, generate the thumbnail (best-effort); any exception after the directory is created removes it again, so no orphan dirs |
| `delete_video(video_id)` | `rm -rf` the video directory (the async delete endpoint calls it via `asyncio.to_thread` so multi-GB removals don't block the event loop) |
| `migrate_loose_files()` | adopt video files sitting loose in `data/` (startup) |

### `analysis.py` — the pipeline orchestrator

Constants: `WINDOW_S = 90.0`, `OVERLAP_S = 15.0`, `MIN_LAST_WINDOW_S = 30.0`.

**`SIGHTLINE_VERIFY`** (env var, read per run via `verification_enabled()`):
whether the automatic confidence-verification stage runs after each analysis.
Default on; `0`/`false`/`no`/`off` (case-insensitive) disables it, anything
else logs a warning and stays on. The `POST /verify` endpoint ignores this
flag (it passes `force=True`), so manual re-scoring always works.

| Function | What it does |
|---|---|
| `run_analysis(video_id, mode)` | Entry point (spawned as an asyncio task); dispatches by mode; catches everything and writes `status: "error"` |
| `verification_enabled() -> bool` | Validated `SIGHTLINE_VERIFY` (default on) |
| `_verify_stage(video_id, analysis, force=False)` | The confidence pass, called after the final merge in both modes: status `"verifying"`, `verify.verify_findings`, then overwrite each scored finding's `confidence`, set `verified=True` and reset `reviewed=False` (a new score invalidates an earlier sign-off), folding usage in. **Never fails the analysis** — any exception logs a warning (folding in `VerifyError.usage`) and the run continues to `done` with self-reported confidence |
| `run_verification(video_id)` | Background task behind `POST /verify`: re-runs `_verify_stage` (with `force=True`) on an existing analysis and always restores `status: "done"` in a `finally` |
| `_prewarm_report_frames(video_id, findings)` | Fire-and-forget asyncio task that extracts all report frames via `report.warm_frames` as soon as a run reaches `done`, so the first report request is instant; failures are logged and never affect the pipeline |
| `_ensure_uploaded(video_id, analysis) -> str` | Return cached `meta.openai_file_id` or upload now (status `uploading`) and cache it |
| `_to_finding(draft, lo, hi) -> Finding` | Materialize a model draft: clamp times to `[lo, hi]`, confidence to `[0, 1]`, compute the id |
| `_windows(duration_s) -> list[(lo, hi)]` | The window plan (see below) |
| `_run_direct(video_id)` | One `analyze()` call over the whole video, merge, verify, done |
| `_run_windowed(video_id)` | Concurrent windows, incremental persistence, merge, verify, done |

### `openai_client.py` — OpenAI wrapper

Constants: `MODEL = "gpt-6.3-astra"`, `BIG_INPUT_THRESHOLD = 272_000` tokens,
`PRICES = {False: (8.0, 40.0), True: (16.0, 60.0)}` $/1M,
`CACHED_INPUT_DISCOUNT = 0.10`. Module state: lazy `_client` singleton,
`_use_schema` flag (see fallback below).

**`SIGHTLINE_REASONING_EFFORT`** (env var, read per request via
`reasoning_effort()`): the Responses API reasoning effort — `low`, `medium`,
or `high`. Default `medium`; anything else logs a warning and falls back to
`medium`. Reasoning tokens bill as output, so `low` is the cheap knob for
windowed runs.

| Function | What it does |
|---|---|
| `client() -> AsyncOpenAI` | Lazy singleton (reads `OPENAI_API_KEY` from env) |
| `upload_video(path) -> str` | Files API upload, `purpose="user_data"`, returns file id |
| `analyze(file_id, text, label="direct") -> (list[FindingDraft], Usage)` | One Responses API call; retries once on unparseable output; `label` names it in logs |
| `reasoning_effort() -> str` | Validated `SIGHTLINE_REASONING_EFFORT` (default `medium`) |
| `add_usage(a, b) -> Usage` | Sum two usages |
| `_request_kwargs(file_id, text, use_schema)` | Builds the exact request (below) |
| `_strict_schema()` | Pydantic JSON schema + `additionalProperties: false` everywhere (strict mode requirement) |
| `_usage(resp) -> Usage` | Token counts (incl. cached input tokens, read defensively from `usage.input_tokens_details.cached_tokens` across SDK shapes) + cost estimate |
| `_parse(text) -> FindingsPayload` | Finds the outermost `{...}` (tolerates fences/prose), validates with Pydantic |

`FindingDraft` is `models.Finding` minus the server-computed `id`;
`FindingsPayload` wraps `{"findings": [...]}`.

### `verify.py` — second-pass confidence scoring

Constants: `MODEL = "gpt-6-luna"`, `PRICE_INPUT = 0.10` / `PRICE_CACHED_INPUT
= 0.01` $/1M (output tokens are not charged on the Decisions API),
`MAX_QUESTIONS_PER_REQUEST = 400`, `MAX_FRAMES = 4`, `FRAME_WIDTH = 768`,
`FRAME_WORKERS = 4`.

The Decisions API cannot read video (no `file_id` inputs), so the clip is
represented by frames extracted locally from `source.<ext>` — nothing extra
is uploaded to the Files API.

**Step by step — how one snag is verified:**

1. The unit of verification is a **merged finding, not an analysis window**.
   The pass runs after merging, when windows no longer exist; what gets
   sampled is the finding's own `start_s`–`end_s` range, which may straddle
   what used to be a window boundary.
2. k frames are extracted from that range with ffmpeg: 4 normally, 2 when the
   span is under 2 s, 1 when `start_s == end_s`; evenly spaced including both
   endpoints, 768 px wide, extracted across findings in a 4-worker thread
   pool.
3. All k frames go inside **one** `predicate` question together with the
   search text (what to look for / where / what it looks like). `gpt-6-luna`
   returns a **single probability per question** — there are no per-frame
   scores and no aggregation code on our side. Aggregation happens inside the
   model, steered by `SHARED_CONTEXT`'s "present in at least one of the
   attached frames" wording, which makes it behave like a max over frames: a
   defect clearly visible in one frame while the camera pans away in the
   others still scores high.
4. Every question for the video travels in **one** Decisions API request
   (chunked only above 400 questions — far beyond realistic finding counts).
   The `answers` array maps back to findings by question `name` = finding id;
   a refused question leaves that finding on its self-reported confidence
   with `verified: false`.

| Function | What it does |
|---|---|
| `extract_frames(video_path, start_s, end_s)` | JPEG frames via ffmpeg, evenly spaced across the finding's time range: 4 normally, 2 if the span is under 2 s, 1 if start == end; 768 px wide, piped to memory (never written to disk) |
| `_extract_all(video_path, findings)` | Frame extraction across findings in a 4-worker thread pool |
| `_question(finding, frames)` | One `predicate` question: `name` = the finding id (how the answer maps back), `instructions` = an `input_text` block (title / location / description + the statement "The described defect is actually present in the attached frames") followed by the frames as base64 `input_image` parts at `detail: "low"` |
| `verify_findings(video_id, findings) -> (dict[id, probability], Usage)` | Model findings only. One `client().decisions.create(...)` call per video (chunked above 400 questions): `model="gpt-6-luna"`, `input=SHARED_CONTEXT`, `questions=[...]`. Each `predicate` answer's `probability` (clamped to `[0, 1]`) is returned keyed by finding id; a per-question `refusal`, or a finding whose frames couldn't be extracted, is simply left out — the caller keeps its self-reported confidence. Raises `VerifyError` (mirror of `AnalyzeError`, carries usage consumed) on API failure |
| `_usage(resp) -> Usage` | Token counts + cost at the Decisions rates (input $0.10/1M, cached $0.01/1M, output free) |

`SHARED_CONTEXT` frames the task for every question at once: a *strict visual
verifier* that must examine every frame, judge only whether the described
defect "is actually present in at least one of the attached frames", must not
"credit the report itself", and is told that normal condition, furniture,
clutter, shadows, reflections and compression artefacts are not defects.
Severity, category, time range and the first pass's reasoning are deliberately
**excluded** from the question text: they are not visual search instructions,
and including them (especially the reasoning) anchors the verifier toward the
first pass's conclusion. The per-question text carries only *what to look for*
(title), *where to look* (location hint) and *what it looks like*
(description).

### `merge.py` — deduplication

| Function | What it does |
|---|---|
| `finding_id(category, title, start_s, source="model") -> str` | `sha1(f"{source}:{category}:{title}:{round(start_s, 1)}")[:10]` |
| `dedupe_ids(findings) -> list[Finding]` | Guarantees unique ids within a list; a residual collision gets a deterministic `-2`/`-3`/… suffix |
| `merge_findings(findings) -> list[Finding]` | Merge to fixpoint, sort by `start_s`, dedupe ids (see algorithm below) |

### `prompt.py` — prompts

| Symbol | What it is |
|---|---|
| `SYSTEM` | The snagging-inspector system prompt: category taxonomy with definitions, severity rubric, rules (report each defect once, timestamps = first/last visible moment, don't invent, finding nothing is valid), and the exact JSON output shape |
| `user_prompt(duration_s, window=None) -> str` | Whole-video instruction, or (with `window`) "Inspect ONLY the segment from X to Y … all timestamps must lie within it" |

### `report.py` — printable HTML report

| Function | What it does |
|---|---|
| `build_report(meta, findings) -> str` | Full self-contained HTML document: title/header carry the video name + generation date (the `<title>` sets the printed PDF's default filename), severity counts, summary table (rows anchor-link to their cards and end in an empty "Resolved" sign-off box for on-site initials), one card per finding (`id = finding id`). Calls `warm_frames` first, so snags added after analysis (e.g. manual ones) get their frame on the first report view |
| `warm_frames(video_id, findings)` | Extract every missing `frames/<id>.jpg` with a bounded thread pool (`FRAME_WORKERS = 4` concurrent ffmpeg). Called by `build_report` (back-fills any missing frames at request time) and by the pipeline's post-`done` pre-warm |
| `_frame_data_uri(video_id, finding) -> str \| None` | Base64 data URI of the finding's cached frame (None if extraction failed) |
| `_summary_row` / `_card` / `_badge` / `_ts` / `_humanize` | Row/card/label rendering helpers |

## API reference

All routes are defined in `app.py`. Every `{video_id}` route returns
**404 `"video not found"`** when the id doesn't exist; only additional errors
are listed. Validation failures of request bodies return FastAPI's standard 422.

| Method & path | Request | Response | Errors |
|---|---|---|---|
| `GET /api/videos` | — | `{"videos": [VideoInfo], "max_upload_mb": int}`, newest first | |
| `POST /api/videos` | multipart `file` | `VideoInfo` | 400 `"not a valid video: <ffprobe error>"`, 413 `"File is <n> MB — the limit is <limit> MB"` |
| `DELETE /api/videos/{video_id}` | — | `{"deleted": true}` — cancels a running analysis task and best-effort deletes the OpenAI file too | |
| `GET /api/videos/{video_id}/stream` | — | the video file (`FileResponse`, media type by ext) | |
| `GET /api/videos/{video_id}/thumbnail` | — | `thumb.jpg` (generated at upload time; lazily regenerated here if missing — frame at `min(1, duration/2)` s, 480px wide) | 500 `"thumbnail generation failed"` |
| `POST /api/videos/{video_id}/analyze` | `{"mode": "auto"\|"direct"\|"windowed"}` (optional; default `auto`) | the seeded `Analysis` (`status: "pending"`); work continues in a background task | 409 `"analysis already running"` |
| `POST /api/videos/{video_id}/verify` | — | the `Analysis` (`status: "verifying"`); re-scores an existing completed analysis in a background task (~$0.001) without re-analysing — findings get fresh `confidence` + `verified: true`, status returns to `done` | 404 `"no analysed findings to verify"`, 409 `"analysis already running"` |
| `GET /api/videos/{video_id}/analysis` | — | `{"analysis": Analysis \| null, "manual": [Finding]}` (manual sorted by `start_s`) — the poll endpoint | |
| `POST /api/videos/{video_id}/findings` | `ManualFindingRequest`: `title`, `category`, `severity`, `description`, `location_hint`, `start_s`, `end_s`, `reasoning` (optional, default `""`) | **201** + the created `Finding` (`source: "manual"`, `confidence: 1.0`, times clamped to `[0, duration]`) | 400 `"start_s must be <= end_s"` |
| `PATCH /api/videos/{video_id}/findings/{finding_id}` | `FindingPatch`: any subset of `title`, `category`, `severity`, `description`, `reasoning`, `location_hint`, `start_s`, `end_s`, `reviewed` | the updated `Finding` (id unchanged) — works on **both** model and manual findings; sets `edited: true` **unless** the patch touches only `reviewed` (a sign-off is not an edit, and doesn't drop the cached report frame) | 400 `"start_s must be <= end_s"`, 404 `"finding not found"`, 409 on a **model** finding while analysis is running |
| `POST /api/videos/{video_id}/findings/mark-reviewed` | — | `{"marked": int, "findings": [Finding]}` — sets `reviewed: true` on every needs-check model finding (one atomic write; no-op write skipped when nothing needed checking) | 404 `"no analysis for this video"`, 409 `"analysis already running"` |
| `DELETE /api/videos/{video_id}/findings/{finding_id}` | — | `{"deleted": true}` — checks `manual.json` first, then model findings | 404 `"finding not found"`, 409 on a **model** finding while analysis is running |
| `GET /api/videos/{video_id}/report` | — | self-contained HTML report; model findings only if `analysis.status == "done"`, manual always | 404 `"no findings to report"`; 409 `"N low-confidence snags haven't been checked yet — review them in the app first."` while any included model finding needs checking (the backend half of the report gate — the frontend shows a "Snags need checking" modal before ever opening this URL, so the 409 catches direct/bookmarked links) |

If `frontend/dist/index.html` exists, the built SPA is mounted at `/`
(StaticFiles, `html=True`).

## The analysis pipeline in depth

### Prompt structure (`prompt.py`)

The **system prompt** (`SYSTEM`, sent as Responses API `instructions`) defines:
the inspector persona, the ten categories with one-line definitions (these are
the source of truth the `Category` Literal must match), the severity rubric
(low = cosmetic, medium = needs a tradesperson, high = safety/loss of
function), behavioral rules, and the required bare-JSON output shape.

The **user prompt** (`user_prompt`) is one or two sentences: whole-video, or —
in windowed mode — the segment constraint. Windowing is purely prompt-level;
the same uploaded file is referenced every time.

### The exact request (`openai_client._request_kwargs`)

```python
client().responses.create(
    model="gpt-6.3-astra",
    instructions=prompt.SYSTEM,
    reasoning={"effort": reasoning_effort()},  # SIGHTLINE_REASONING_EFFORT, default "medium"
    tools=[{"type": "video_read", "execution": "server"}],
    input=[{
        "role": "user",
        "content": [
            {"type": "input_video_reference", "execution": "server", "file_id": file_id},
            {"type": "input_text", "text": text},
        ],
    }],
    # when _use_schema (the default):
    text={"format": {"type": "json_schema", "name": "snagging_findings",
                     "strict": True, "schema": _strict_schema()}},
)
```

The structured-output schema is generated from the `FindingsPayload` Pydantic
model, with `additionalProperties: false` injected into every object node
(strict-mode requirement). **Fallback:** if the API returns `BadRequestError`
with the schema attached (some combinations of `json_schema` + `video_read`
are rejected), the module-level `_use_schema` flips to `False` for the rest of
the session and the request is re-sent without `text.format`; `_parse()` then
extracts the outermost `{...}` from `output_text` and validates it with
Pydantic anyway — so the `Finding` shape is enforced either way.

### Retry rules

Two layers:

1. **Inside `openai_client.analyze`** — up to 2 attempts per call, retrying
   only when the response parsed/validated badly (`ValidationError` /
   `ValueError`). Usage from *all* attempts is accumulated and returned.
   Any failure (parse failure after retry, transport/API error other than the
   one-time schema fallback) raises `AnalyzeError`, whose `usage` attribute
   carries the tokens already consumed, so failed attempts still count toward
   `Analysis.usage` / `est_cost_usd`.
2. **Per window in `analysis._run_windowed`** — each window gets one retry on
   *any* exception from `analyze()`. A window that fails both attempts is
   counted in `failed`; its findings are simply missing. If every window
   fails, the analysis errors; otherwise it completes with
   `error: "N of M windows failed"`. Direct mode has no outer retry — an
   exception from `analyze()` fails the whole run via `run_analysis`'s
   catch-all.

### Cost computation (`openai_client._usage`)

Per-request estimate: input tokens × $8/1M and output × $40/1M, switching to
the long-context tier of $16/$60 when `input_tokens > 272_000`
(`BIG_INPUT_THRESHOLD`). The tier is decided per request from its own input
size. **Prompt-cache discount:** cached input tokens (read defensively from
`usage.input_tokens_details.cached_tokens` — attribute or dict, any missing
piece counts as 0, clamped to `input_tokens`) bill at 10% of the applicable
input rate (`CACHED_INPUT_DISCOUNT`); the remainder bills at the full rate.
All windowed requests share an identical prefix (system prompt + video
reference), so the discount routinely applies. `Usage.cached_tokens` records
the count (default 0, so pre-existing `analysis.json` files still parse).
`est_cost_usd` is accumulated across windows (and across retry attempts
within a call, **including failed ones** via `AnalyzeError.usage`) into
`Analysis.usage`, which also absorbs the verification pass's usage at the
Decisions-API rates (`verify._usage`: $0.10/1M input, $0.01/1M cached, output
free — so the token counts in `Analysis.usage` mix the two models, but the
cost is right). The cost is kept in `analysis.json`; the UI top bar no longer
displays it.

### Window plan (`analysis._windows`)

Windows are `(start, start + 90)` with `start` advancing by 75 (90 − 15
overlap) while a full window still fits. The remainder becomes the final
window — **unless** it is shorter than 30 s (`MIN_LAST_WINDOW_S`), in which
case the previous window is extended to `duration_s` instead of emitting a
tiny final window. A video ≤ 90 s produces the single window
`(0, duration_s)`. Examples:

- 240 s → `(0, 90), (75, 165), (150, 240)`
- 250 s → `(0, 90), (75, 165), (150, 240), (225, 250)` → last is 25 s < 30 →
  folded: `(0, 90), (75, 165), (150, 250)`

Concurrency is capped at 3 in-flight OpenAI requests (`asyncio.Semaphore(3)`);
shared `analysis` mutation + disk write happens under an `asyncio.Lock` as each
window finishes, so `analysis.json` always holds the findings so far.

### Merge algorithm (`merge.merge_findings`)

Pairwise rule: two findings merge iff same `category` **and** the gap between
their time ranges is ≤ `MERGE_GAP_S` (2.0 s) — overlap, touch, or near-touch
all count (`max(start) - min(end) <= 2.0`), so a defect clamped to opposite
sides of a window boundary dedups. Applied greedily against an accumulator and
repeated until a full pass changes nothing (fixpoint), then sorted by `start_s`
and run through `dedupe_ids`. Merging two findings (`_merge_pair`): keep the
higher-confidence one's text fields (title/description/reasoning/location),
union the time range, take the max severity (by rank) and max confidence, and
recompute the id from the merged category + title + start. Used in both modes —
direct mode too, to dedup within a single response.

Finding ids are `sha1("model:" + category + ":" + title + ":" + rounded
start)[:10]` (`merge.finding_id`); manual ids use the same recipe with a
`manual:` salt and are additionally checked against every existing model and
manual id (`app.add_manual_finding`). Any list persisted to `analysis.json`
(each windowed flush and the final merge) passes through `dedupe_ids`, so ids
are unique within a findings list.

## Logging

- Configured in `app.setup_logging` (called from `lifespan`):
  `logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(), ...)`
  with format `%(asctime)s %(levelname)-8s %(name)s: %(message)s`. Uvicorn's
  own loggers keep their handlers; this covers the app's module loggers
  (each file does `logger = logging.getLogger(__name__)`).
- Turn on debug: `LOG_LEVEL=DEBUG uv run uvicorn app:app --port 8000`.
- **INFO**: lifecycle events — video created/deleted, mode resolution, window
  plan, OpenAI upload (size/duration/file id), per-request timing + tokens +
  cost, merge in/out counts, verification request (question count, timing,
  tokens, cost) and "verified N of M findings", finding add/edit/delete,
  report build, startup migration counts.
- **WARNING**: rejected uploads, per-window first-attempt failures, schema
  fallback, invalid-output retries, failed OpenAI file deletes, skipped
  migration files.
- **ERROR**: analysis failures, requests failed after retry, all-windows-failed.
- **DEBUG**: full prompt per request, raw model `output_text`, full finding
  dump after an edit. (DEBUG logs include complete model outputs — noisy but
  invaluable when the model returns malformed JSON.)

## Where do I look if…

| Task | Where |
|---|---|
| Change the window size / overlap / final-window folding | `analysis.py` — `WINDOW_S`, `OVERLAP_S`, `MIN_LAST_WINDOW_S`, `_windows()` |
| Change the auto-mode threshold (120 s) | `app.py start_analysis` |
| Change analysis concurrency | `analysis.py _run_windowed` — `asyncio.Semaphore(3)` |
| Add a finding category | `models.py Category` Literal + `prompt.py SYSTEM` taxonomy + frontend `api.ts Category` + `SnagForm.tsx CATEGORIES` |
| Change the model, pricing, or request shape | `openai_client.py` — `MODEL`, `PRICES`, `BIG_INPUT_THRESHOLD`, `CACHED_INPUT_DISCOUNT`, `_request_kwargs` |
| Change reasoning effort | `SIGHTLINE_REASONING_EFFORT` env var (low/medium/high, default medium) |
| Change the upload size cap | `SIGHTLINE_MAX_UPLOAD_MB` env var (positive integer, default 500) |
| Turn the confidence verification pass off | `SIGHTLINE_VERIFY=0` (the `/verify` endpoint still works) |
| Change frames per finding / frame size / verifier model | `verify.py` — `MAX_FRAMES`, `FRAME_WIDTH`, `FRAME_WORKERS`, `MODEL` |
| Tune the verifier's strictness | `verify.py` — `SHARED_CONTEXT`, `_question` |
| Change the low-confidence review threshold (0.6) | `models.py` and `frontend/src/api.ts` — `LOW_CONFIDENCE` (both, by hand) |
| The report refuses to build (409) | unticked low-confidence snags — tick them in the UI or `POST .../findings/mark-reviewed`; the gate is `app.get_report` + `app.needs_check` |
| A tick (`reviewed`) disappeared after a re-analysis or `/verify` | by design: `analysis._verify_stage` resets `reviewed` on every finding it re-scores |
| Change report-frame extraction concurrency | `report.py` — `FRAME_WORKERS` |
| Tune what the model looks for / severity rubric | `prompt.py SYSTEM` |
| Change how duplicates merge | `merge.py` — `MERGE_GAP_S`, `_near`, `_merge_pair` |
| Change the report look or content | `report.py` — `_CSS`, `build_report`, `_card` |
| Change where data lives on disk / ffmpeg paths | `store.py` — `DATA_DIR`, `FFPROBE`, `FFMPEG` |
| Change the frontend poll rate (2 s) | `frontend/src/components/AnalysisView.tsx` |
| Add an endpoint | `app.py` (+ a typed wrapper in `frontend/src/api.ts`) |
| Debug "why did the model return garbage" | `LOG_LEVEL=DEBUG`, look for `request [...] output:` in `openai_client.analyze` |
