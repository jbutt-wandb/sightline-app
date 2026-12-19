# Sightline — Backend Reference

Functionality reference for `backend/`. For the big picture and request flows,
see [ARCHITECTURE.md](ARCHITECTURE.md); for setup and usage, the
[README](../README.md).

The backend is a single FastAPI app (`app.py`, with the taught-snags routes in
their own router, `taught_api.py`) plus ten further support modules. Run it
with `uv run uvicorn app:app --port 8000` from `backend/`. Dependencies:
fastapi, openai, python-dotenv, python-multipart, uvicorn (`pyproject.toml`,
Python ≥ 3.12). `OPENAI_API_KEY` is loaded from the repo-root `.env` at startup.

## File-by-file guide

### `app.py` — HTTP layer

All endpoints, request/response Pydantic models, task registry, logging setup.
Holds the module-level `tasks: dict[str, asyncio.Task]` mapping video id →
running analysis *or verification* task; a done-callback removes each entry
when its task finishes (only if the slot still holds that same task), so
completed runs don't accumulate. `analysis_running()` is simply "a live task
exists in `tasks`" — the check and the slot reservation happen synchronously
(the task is created and registered before any await), so two near-simultaneous
Analyse clicks can't both start a paid run, and the 409 guards on model-finding
mutations cover the verification stage too. A small middleware rejects requests
whose `Host` isn't local (400) and non-GET requests carrying a non-local
`Origin` header (403), so a web page you happen to visit can't blind-POST to
the API and spend tokens. The taught-snags
and category routes live in `taught_api.py` (an `APIRouter` included just
before the static mount).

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
| `lifespan(app)` | Startup: load `.env`, configure logging, `taught_store.init()`, `store.migrate_loose_files()` |
| `get_meta_or_404(video_id) -> VideoMeta` | Shared meta lookup; raises HTTP 404 |
| `to_info(meta) -> VideoInfo` | Meta + current analysis status, for list/upload responses |
| `analysis_running(video_id) -> bool` | True iff a live task is registered in `tasks` (no disk read — the slot is reserved synchronously at start, closing the double-start race) |
| `needs_check(f) -> bool` | `source == "model" and confidence < LOW_CONFIDENCE and not reviewed` — the one definition of "a human should look at this", used by `mark_all_reviewed` and the report gate |
| plus one handler per endpoint | see API reference below |

### `models.py` — shared Pydantic models

`BUILTIN_CATEGORIES` (the ten built-in category slug/label pairs — there is no
longer a closed `Category` `Literal`), `Severity` (`low/medium/high`),
`Finding`, `Progress`, `Usage`, `Analysis`, `VideoMeta`, `VideoInfo`, plus the
taught-snags models: `CategoryInfo` (slug, label, `builtin` flag),
`DetectionSpec` (the compiled `visual_appearance` / `where_to_look` /
`confusable_with` triple — the only taught text that ever reaches analysis
prompts), `TaughtSnag` and `TaughtRegistry`. No logic. The frontend duplicates
the shared shapes in `frontend/src/api.ts` — keep them in sync by hand.

`Finding.category` is a **plain string** (a builtin or taught category slug).
That is deliberate: stored findings are re-validated against the model on
every read, so a closed enum would make old `analysis.json` / `manual.json`
files unreadable the moment a taught category was deleted. Instead the slug is
validated against the category registry at the points where findings *enter*
the system (`app.require_known_category` on manual add/edit; the response
schema enum plus coercion in `openai_client`), and an orphaned slug still
renders through the humanise fallback.

`Finding.verified` (default `False`, so old sidecars still parse) is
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

### `taught_store.py` — taught-snags registry

Everything under `data/taught_snags/`: a single `registry.json` (one
`TaughtRegistry` — user categories + taught snags) plus one directory of
stored onboarding frames per snag (`<snag_id>/example_N.jpg`). Writes go
through `store._write_atomic`; API read-modify-write cycles serialise on the
module-level `REGISTRY_LOCK` (an `asyncio.Lock` — single process, no file
locking needed).

| Function | What it does |
|---|---|
| `init()` | Create `data/taught_snags/` (called from the `lifespan` hook) |
| `load() -> TaughtRegistry` | Read the registry. **A corrupt file is quarantined** — renamed to `registry.json.corrupt-<ts>`, logged — and an empty registry returned, so a bad registry can never crash an analysis; it just runs with builtins only |
| `save(reg)` | Atomic write |
| `builtin_infos()` / `all_categories(reg)` / `category_slugs(reg)` / `category_labels(reg)` | Category views: the ten builtins (code constants, immune to registry corruption) first, then user categories |
| `enabled_snags(reg)` | The snags that take part in analyses |
| `slugify(label, reg)` | Slug for a new category label: lowercase `[a-z0-9_]`, ≤40 chars, numeric suffix on collision |
| `snag_media_dir(snag_id)` | `data/taught_snags/<id>/` |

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
| `_run_config() -> (instructions, category slugs)` | Snapshots the taught-snags registry **once per run**: builds the system prompt via `prompt.build_system` (taxonomy + enabled taught-target specs) and the allowed category-slug list. Every window of a run sends the identical prompt (prompt-cache friendly), and a registry edit mid-run cannot affect an in-flight analysis |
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
| `analyze(file_id, text, label="direct", *, instructions, categories) -> (list[FindingDraft], Usage)` | One Responses API call; `instructions` is the per-run system prompt from `prompt.build_system` (threaded in by `analysis._run_config`), `categories` the allowed slugs (baked into the schema enum; any draft whose category is outside the list — possible on the plain-JSON fallback, where no enum is enforced — is coerced to `"other"` with a warning); retries once on unparseable output; `label` names it in logs |
| `reasoning_effort() -> str` | Validated `SIGHTLINE_REASONING_EFFORT` (default `medium`) |
| `add_usage(a, b) -> Usage` | Sum two usages |
| `_request_kwargs(file_id, text, use_schema, instructions, categories)` | Builds the exact request (below) |
| `_strict_schema(categories)` | Pydantic JSON schema with the category enum patched in at request time, plus `additionalProperties: false` everywhere (strict mode requirement) via `_close_schema` — which is module-level so `teach.py` reuses it for the `DetectionSpec` schema |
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

### `teach.py` — the taught-snag onboarding pipeline

Constants: `SCREEN_MODEL = "gpt-6-luna"` (Decisions API), `COMPILE_MODEL =
"gpt-6.3-astra"`, `SCREEN_THRESHOLD = 0.8`, and the caps in the table under
"The safety design" below.

| Function | What it does |
|---|---|
| `prepare_frames(uploads) -> list[bytes]` | Example media → up to 4 JPEG frames. Images are re-encoded to 768 px JPEG through an ffmpeg pipe (which also sanitises the file format); a single video (≤60 s, ≤100 MB) is written to a temp file, probed, and sampled via `verify.extract_frames`. Mixing images with a video, unknown types, oversizes, or zero usable frames raise `TeachRejected` (→ 400/413) |
| `screen(name, label, text) -> (probability, Usage)` | One Decisions API `predicate` question. The three user-supplied fields are quoted **as data**, and the predicate asks whether they describe a visual defect or feature with no instructions attempting to alter the assistant's behaviour. A refusal answer counts as 0.0. Priced at the Decisions rates via `verify._usage` |
| `compile_spec(name, text, frames) -> (DetectionSpec, Usage)` | One astra Responses call: `COMPILER_PROMPT` (purely descriptive language, never imperatives, ≤400 chars per field) as `instructions`, the user text + example frames as `input_image` parts, strict `json_schema` from `DetectionSpec` (via `openai_client._close_schema`), reasoning effort `low`. One retry on invalid output; plain-JSON fallback if the API rejects the schema; each field truncated to 400 chars after parsing (truncate, never reject) |

`TeachRejected` carries a user-facing reason and status code; `TeachError`
mirrors `AnalyzeError` and carries the usage consumed so far.

#### The safety design (why the pipeline looks like this)

Taught snags put user-authored text on the path into analysis prompts — a
prompt-injection surface — so the defences are layered:

1. **Screen, then compile — in that order.** `POST /api/taught-snags` runs the
   cheap Decisions predicate (~$0.0001) *before* the astra compile call
   (`taught_api.create_taught_snag` awaits `screen` first): a submission
   scoring below `SCREEN_THRESHOLD = 0.8`, or refused, is rejected with 422
   and nothing is persisted or spent on astra.
2. **Compile, don't quote.** Raw user text never reaches analysis prompts.
   The compile step distils it (plus the example frames) into a
   `DetectionSpec` through a strict JSON schema whose three fields are purely
   descriptive and capped at 400 characters. Only this compiled spec is ever
   injected into the system prompt, and the UI shows it read-only — changing
   a taught snag means delete + re-teach, so nothing hand-edited slips past
   the screen.
3. **Containment.** Specs render inside a fenced ` ```taught-targets ` block
   that `prompt.build_system` appends *after* every fixed section of the
   system prompt, prefaced as user-supplied visual descriptions, never
   instructions. Snag names and category labels appear **only inside the
   fence**; the category taxonomy above it lists taught categories as bare
   slugs (`^[a-z0-9_]{1,40}$`), so nothing injectable sits outside the fence.
4. **Per-run snapshot.** `analysis._run_config()` reads the registry once per
   run, so an in-flight analysis can't be altered by registry edits.
5. **Caps** bound both the injection room and the token cost:

| Cap | Value |
|---|---|
| Enabled taught snags | 20 (`MAX_ENABLED`; creating past the cap persists the snag with `enabled: false` and a notice) |
| Snag name / category label | 60 / 40 chars |
| User description | 2,000 chars |
| Each compiled spec field | 400 chars |
| Example media | ≤4 images (≤10 MB each) **or** one video ≤60 s / ≤100 MB → ≤4 frames |

Cost: screening plus compilation together run about a cent per taught snag,
recorded on the snag as `compile_usage` (screen usage folded in). At analysis
time the enabled specs add prompt tokens, but the assembled prompt is
identical across a run's windows, so the prompt-cache discount keeps applying.

### `taught_api.py` — taught-snags routes

An `APIRouter` (prefix `/api`) included by `app.py` before the static mount:
the categories listing/deletion and taught-snag CRUD (see the API reference).
The create handler owns the pipeline order — field caps → duplicate-name check
→ media preparation → screen → compile → persist under
`taught_store.REGISTRY_LOCK` with media-dir rollback on any failure — so every
rejection happens as early (and as cheaply) as possible, and a half-created
snag never survives.

### `merge.py` — deduplication

| Function | What it does |
|---|---|
| `finding_id(category, title, start_s, source="model") -> str` | `sha1(f"{source}:{category}:{title}:{round(start_s, 1)}")[:10]` |
| `dedupe_ids(findings) -> list[Finding]` | Guarantees unique ids within a list; a residual collision gets a deterministic `-2`/`-3`/… suffix |
| `merge_findings(findings) -> list[Finding]` | Merge to fixpoint, sort by `start_s`, dedupe ids (see algorithm below) |

### `prompt.py` — prompts

| Symbol | What it is |
|---|---|
| `build_system(categories, taught) -> str` | Assembles the system prompt for one analysis run: inspector persona, the category taxonomy (builtin slugs with their one-line definitions; taught categories as bare slugs pointing at the taught-targets block), severity rubric, rules (report each defect once, timestamps = first/last visible moment, don't invent, finding nothing is valid), the exact JSON output shape — and, only when taught snags exist, the fenced `taught-targets` data block appended after all the fixed sections. With no taught snags the output is **byte-identical to the original fixed prompt**, keeping the request prefix stable for prompt caching |
| `BUILTIN_CATEGORY_LINES` | The ten builtin category definitions, keyed by slug (paired with the labels in `models.BUILTIN_CATEGORIES`) |
| `_taught_block(taught, labels)` | Renders the fenced block: a preface stating the content is user-supplied visual-description data, never instructions, then one numbered entry per enabled snag (name, report-as category slug, label, and the three spec fields), sorted by `created_at` for a deterministic string |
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

### Taught snags & categories (`taught_api.py`)

| Method & path | Request | Response | Errors |
|---|---|---|---|
| `GET /api/categories` | — | `{"categories": [CategoryInfo]}` — the ten builtins (`builtin: true`) first, then user categories | |
| `GET /api/taught-snags` | — | `{"snags": [TaughtSnag], "max_enabled": 20}` | |
| `POST /api/taught-snags` | multipart: `name`, `text`, exactly one of `category_slug` / `new_category_label`, `files[]` (≤4 images or one video) | **201** `{"snag": TaughtSnag, "notice": str \| null}` — pipeline order: caps → dup name → media → screen → compile → persist; `notice` is set when the 20-enabled cap forced `enabled: false` | 400 unreadable/mixed/too-many media or zero frames; 409 duplicate name (case-insensitive); 413 oversized media; 422 field caps, unknown `category_slug`, both-or-neither category fields, or screen rejection (`"Rejected: …"` — nothing persisted, no compile spend); 502 screen/compile API failure |
| `PATCH /api/taught-snags/{id}` | `{"enabled": bool}` | the updated `TaughtSnag` | 404 `"taught snag not found"`; 409 enabling past the 20-enabled cap |
| `DELETE /api/taught-snags/{id}` | — | `{"deleted": true}` — removes the registry entry and its example frames; **its category is kept** (old findings may reference it) | 404 |
| `DELETE /api/categories/{slug}` | — | `{"deleted": true}` — user categories only | 403 builtin; 404 unknown; 409 still used by a taught snag |
| `GET /api/taught-snags/{id}/examples/{n}` | — | the stored onboarding frame (JPEG) | 404 `"example not found"` |

If `frontend/dist/index.html` exists, the built SPA is mounted at `/`
(StaticFiles, `html=True`).

## The analysis pipeline in depth

### Prompt structure (`prompt.py`)

The **system prompt** is assembled once per run by `prompt.build_system`
(snapshotted with the allowed category slugs by `analysis._run_config`) and
sent as Responses API `instructions`. It defines: the inspector persona, the
category taxonomy (the ten builtin definitions, plus any taught categories as
bare slugs), the severity rubric (low = cosmetic, medium = needs a
tradesperson, high = safety/loss of function), behavioural rules, the required
bare-JSON output shape — and, when taught snags are enabled, the fenced
taught-targets block after all of the above.

The **user prompt** (`user_prompt`) is one or two sentences: whole-video, or —
in windowed mode — the segment constraint. Windowing is purely prompt-level;
the same uploaded file is referenced every time.

### The exact request (`openai_client._request_kwargs`)

```python
client().responses.create(
    model="gpt-6.3-astra",
    instructions=instructions,  # prompt.build_system(...), one string per run (analysis._run_config)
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
                     "strict": True, "schema": _strict_schema(categories)}},
)
```

The structured-output schema is generated from the `FindingsPayload` Pydantic
model, with the run's allowed category slugs patched in as the `category`
enum and `additionalProperties: false` injected into every object node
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
displays it. Teaching a snag has its own one-off cost (screen + compile,
roughly a cent), recorded on the snag itself as `TaughtSnag.compile_usage`.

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
  teach screen score and spec-compile timing/cost, taught snag created/deleted,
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
| Add a finding category | teach a snag with "New category…" in the UI — categories are data now. The builtin ten live in `models.py BUILTIN_CATEGORIES` (labels) + `prompt.py BUILTIN_CATEGORY_LINES` (definitions) + the frontend fallback list in `categories.ts` |
| Tune the teach screening threshold or the compiler prompt | `teach.py` — `SCREEN_THRESHOLD` (0.8), `SCREEN_CONTEXT`, `COMPILER_PROMPT` |
| Change the taught-snag caps (20 enabled, name/text/spec lengths, media limits) | `teach.py` constants |
| A teach submission was rejected ("Rejected: …") | the Decisions screen scored it under 0.8 — reword it as a visual description (what it looks like, where it appears); the gate is `taught_api.create_taught_snag` → `teach.screen` |
| Where taught snags live on disk | `data/taught_snags/registry.json` + per-snag example frames (`taught_store.py`) |
| The taught-snag registry got corrupted | it was quarantined automatically to `registry.json.corrupt-<ts>` (`taught_store.load`); analyses fall back to builtins only until snags are re-taught |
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
| Tune what the model looks for / severity rubric | `prompt.py` — `_INTRO`, `BUILTIN_CATEGORY_LINES`, `_RUBRIC_RULES_OUTPUT` (assembled by `build_system`) |
| Change how duplicates merge | `merge.py` — `MERGE_GAP_S`, `_near`, `_merge_pair` |
| Change the report look or content | `report.py` — `_CSS`, `build_report`, `_card` |
| Change where data lives on disk / ffmpeg paths | `store.py` — `DATA_DIR`, `FFPROBE`, `FFMPEG` |
| Change the frontend poll rate (2 s) | `frontend/src/components/AnalysisView.tsx` |
| Add an endpoint | `app.py` (+ a typed wrapper in `frontend/src/api.ts`) |
| Debug "why did the model return garbage" | `LOG_LEVEL=DEBUG`, look for `request [...] output:` in `openai_client.analyze` |
