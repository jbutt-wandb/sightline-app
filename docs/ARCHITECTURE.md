# Sightline — Architecture

How the app hangs together, for someone joining the project. For what the app
*does* and how to run it, see the [README](../README.md). For a backend
function/endpoint reference, see [BACKEND.md](BACKEND.md).

## Overview

Sightline is a two-process app: a React SPA (Vite, `frontend/`) talking JSON to
a FastAPI backend (`backend/`), which keeps all state as plain files on disk
under `data/` (`videos/<id>/` per video, `taught_snags/` for the taught-snags
registry) and calls OpenAI for the actual video understanding.
Each video is uploaded once to OpenAI's Files API; every analysis request then
references that file through the Responses API with the server-side
`video_read` tool. After the merge, a second, much cheaper OpenAI call — the
Decisions API (`gpt-6-luna`) — verifies each finding against frames sampled
locally with ffmpeg and rewrites its confidence. Users can also *teach* the
tool new snag types: each taught snag is screened and compiled once at
onboarding (see "Teach a snag type" below), and every later analysis prompt
carries the compiled detection specs. There is no database, no
auth, no job queue — analyses run as `asyncio` tasks inside the single backend
process, and the frontend polls for progress.

```
+--------------------+        /api/*  (JSON, video stream, HTML report)
|  Browser           | <----------------------------------------+
|  React SPA (Vite)  |                                          |
+--------------------+                                          v
                                                      +--------------------+
                                                      |  FastAPI backend   |
                                                      |  backend/app.py    |
                                                      +---------+----------+
                                                        |                |
                                 reads/writes JSON +    |                |  Files API (upload once)
                                 video + frames (ffmpeg)|                |  Responses API + video_read
                                                        |                |  Decisions API (confidence, teach screen)
                                                        v                v
                                            +------------------+   +-------------+
                                            | disk             |   |  OpenAI     |
                                            | data/videos/<id>/|   | gpt-6.3-    |
                                            +------------------+   |  astra +    |
                                                                   | gpt-6-luna  |
                                                                   +-------------+
```

In dev mode Vite serves the SPA on :5173 and proxies `/api` to :8000
(`frontend/vite.config.ts`); in prod mode the backend mounts `frontend/dist`
as static files at `/` (bottom of `app.py`).

## Data model

All models live in `backend/models.py`; the frontend mirrors them as TypeScript
types in `frontend/src/api.ts`.

| Model | What it is |
|---|---|
| `Finding` | One snag: `id`, `category` (a builtin or taught category slug — a plain string, so old sidecars outlive category deletions), `severity` (`low/medium/high`), `title`, `description`, `reasoning`, `start_s`/`end_s`, `confidence`, `verified` (True once the confidence came from the verification pass rather than the model's self-estimate), `reviewed` (True once a human ticked the snag as checked; reset when a new verified score arrives), `location_hint`, `source` (`"model"` or `"manual"`), `edited` |
| `Analysis` | One analysis run: `status` (`pending/uploading/analyzing/merging/verifying/done/error`), `mode` (`direct/windowed`), `progress` (windows done/total + current range), `findings`, `error`, `usage` (tokens + est. cost) |
| `VideoMeta` | One video: `id` (8-hex uuid prefix), `name`, `duration_s`, `width`, `height`, `ext`, `openai_file_id` (cached OpenAI Files API id), `created_at` |
| `VideoInfo` | The library-view projection of `VideoMeta` + current `analysis_status`, plus card data: `uploaded_at` (`created_at`, falling back to source-file mtime for old metas), `findings_total` and `severity_counts` (model + manual findings), and `windows_done`/`windows_total` for the live progress strip; built by `app.py to_info()` |
| `TaughtRegistry` / `TaughtSnag` / `CategoryInfo` / `DetectionSpec` | The taught-snags registry (see "Teach a snag type" below): user categories (slug + display label; the ten builtins stay code constants in `BUILTIN_CATEGORIES`) and taught snags, each keeping the user's original text, example-frame count, screen probability, compile cost, and its compiled `DetectionSpec` — the only taught text that ever reaches analysis prompts |

### On disk: `data/videos/<id>/`

All reads/writes go through `backend/store.py` — no other module touches paths
directly (except `report.py` via `store.frame_path` / `store.video_path`).

| File | Written by | Read by | Notes |
|---|---|---|---|
| `source.<ext>` | `store.create_video` (on upload / startup migration) | `/stream` endpoint, ffmpeg (thumbnail, report frames), OpenAI upload | The original video bytes, renamed |
| `meta.json` | `store.save_meta` — on create, and again when `analysis._ensure_uploaded` caches `openai_file_id` | `store.get_meta` everywhere | One `VideoMeta` |
| `analysis.json` | `store.write_analysis` — `app.start_analysis` seeds it, then `analysis.py` rewrites it after every state change / finished window; `app.edit_finding` / `app.delete_finding` also touch it for model findings | `store.read_analysis` — the `/analysis` poll endpoint, report, `to_info` | The latest `Analysis`. **Overwritten wholesale on re-analysis.** |
| `manual.json` | `store.write_manual` — add/edit/delete manual snag endpoints | `store.read_manual` — `/analysis` poll, report | A bare JSON list of `Finding`s with `source: "manual"` |
| `thumb.jpg` | `/thumbnail` endpoint, lazily via ffmpeg on first request | same endpoint | 480px-wide frame at t=1s |
| `frames/<finding_id>.jpg` | `report._frame_data_uri`, lazily via ffmpeg at the finding's midpoint | same function (cache) | Embedded as base64 data URIs in the report |

**Why manual snags live in a separate file:** re-running an analysis rewrites
`analysis.json` from scratch (new `Analysis` object, new findings). Keeping
inspector-added snags in `manual.json` means they are untouched by that
rewrite — they survive re-analysis by construction, not by careful merging.
The API (`GET /analysis`) returns both and the frontend concatenates them.

### On disk: `data/taught_snags/`

All access goes through `backend/taught_store.py`: a single `registry.json`
(one `TaughtRegistry` — user categories + taught snags, written atomically)
plus one `<snag_id>/example_N.jpg` directory of stored onboarding frames per
snag. A corrupt registry is quarantined (renamed to
`registry.json.corrupt-<ts>`) and treated as empty, so a bad file can never
crash an analysis; the builtin categories are code constants and immune.
API read-modify-write cycles serialise on `taught_store.REGISTRY_LOCK`.

## Request flows

### 1. Upload a video

1. `UploadZone.tsx` (drop or file picker) → `api.ts uploadVideo()` → `POST /api/videos` (multipart).
2. `app.py upload_video` streams the file to a temp file in 1 MB chunks.
3. `store.create_video`: `store.probe` runs ffprobe (rejects non-videos with
   `ProbeError` → HTTP 400), generates an 8-char id, moves the file to
   `data/videos/<id>/source.<ext>`, writes `meta.json`.
4. Response is a `VideoInfo`; `Library.tsx` refreshes its list.

Files dropped straight into `data/` are adopted the same way on startup by
`store.migrate_loose_files` (called from the `lifespan` hook in `app.py`).

### 2. Run an analysis

1. Two entry points, both through `AnalyseModal.tsx` (radio cards: Auto —
   default and recommended — or Windowed; direct mode is no longer offered in
   the UI, though the API still accepts it):
   - **At upload**: picking/dropping files in the library opens the
     "Analyse after upload" modal. *Upload & analyse* queues each file and
     calls `startAnalysis()` as soon as its upload completes; *Upload only*
     skips analysis. One mode choice covers the whole batch.
   - **On the video screen**: the Analyse button opens the same modal
     (titled "Re-analyse video", with a findings-will-be-replaced/cost
     warning, when a done analysis exists) → `api.ts startAnalysis()` →
     `POST /api/videos/{id}/analyze`.
2. `app.py start_analysis`: 409 if `analysis_running()` (running status on disk
   *and* a live task in the module-level `tasks` dict — a stale "analyzing" left
   by a crash doesn't block). Resolves `auto` → `windowed` if `duration_s > 120`
   else `direct`. Writes a `pending` `Analysis` to disk, then
   `asyncio.create_task(run_analysis(video_id, mode))` and returns immediately.
3. `analysis.py run_analysis` dispatches to `_run_direct` or `_run_windowed`;
   any exception is caught and written to disk as `status: "error"`.
4. Both paths first call `_ensure_uploaded`: reuse `meta.openai_file_id` if
   cached, else set status `uploading`, call `openai_client.upload_video`
   (Files API, purpose `user_data`) and cache the id in `meta.json`. Both also
   snapshot the taught-snags registry **once per run**
   (`analysis._run_config()`): the system prompt (`prompt.build_system` —
   category taxonomy plus any enabled taught-target specs) and the allowed
   category slugs are fixed for the whole run, so every window sends an
   identical prompt (prompt-cache friendly) and a registry edit mid-run cannot
   affect an in-flight analysis.
5. **Direct**: one `openai_client.analyze(file_id, prompt.user_prompt(duration))`
   call over the whole video, then `merge_findings` (dedup within one response),
   `status: "done"`, write.
6. **Windowed**: `_windows(duration_s)` plans 90 s windows advancing 75 s each
   (so 15 s overlap: `WINDOW_S = 90`, `OVERLAP_S = 15`); a would-be final window
   shorter than `MIN_LAST_WINDOW_S = 30` is folded into the previous window
   instead of standing alone. All windows run concurrently via
   `asyncio.gather`, throttled by `asyncio.Semaphore(3)`. Each window's prompt
   (`prompt.user_prompt(duration, window=...)`) constrains the model to that
   time range — the video is *not* cut; the same uploaded file is sent each
   time. Each window gets one retry; per-window results are clamped to the
   window range (`_to_finding`), appended under an `asyncio.Lock`, and
   persisted to `analysis.json` immediately — this incremental persistence is
   what makes findings "stream in" to the polling frontend. After all windows:
   `status: "merging"`, then `merge.merge_findings` dedups cross-window
   duplicates (all-failed → `status: "error"`; partial failures set `error`
   to "N of M windows failed").
7. **Confidence verification** (`analysis._verify_stage`, both modes, after
   the final merge): status `"verifying"`, then `verify.verify_findings`
   samples frames from each model finding's time range with ffmpeg and sends
   one Decisions API request (`gpt-6-luna`, one predicate question per
   finding, its frames attached). The unit is the merged finding — windows no
   longer exist by this stage — and the model returns one probability per
   finding, never per frame: the "in at least one of the attached frames"
   prompt wording makes the model itself aggregate across frames (max-like).
   Each answer's probability overwrites that
   finding's `confidence` and sets `verified: true` (and resets
   `reviewed: false` — a new score invalidates an earlier sign-off); refusals
   and frame-extraction failures keep the self-reported value. Any verification
   failure logs a warning and the analysis still completes — it never fails
   the run. `SIGHTLINE_VERIFY=0` skips the stage. Then `done`.
   `POST /api/videos/{id}/verify` runs the same stage on an existing done
   analysis (handy after the fact: ~$0.001 instead of a full re-analysis).
8. Frontend side: `AnalysisView` polls `GET /analysis` every 2 s while a
   running status is seen, rendering findings as they appear.

### 3. Add / edit / delete a snag

- **Add**: `FindingsPanel` "+ Add snag" renders `SnagForm` with
  `initialStart = playbackTime()` (current player position) →
  `api.ts createFinding()` → `POST /api/videos/{id}/findings` →
  `app.py add_manual_finding`: validates `start_s <= end_s` (400), clamps both
  to `[0, duration]`, derives the id from sha1 of category+start+title, writes
  `manual.json`.
- **Edit**: expanding a `FindingCard` and hitting Edit reuses `SnagForm`
  (prefilled via `initial`) → `PATCH /api/videos/{id}/findings/{finding_id}` →
  `app.py edit_finding`: searches **both** the model findings in
  `analysis.json` and `manual.json`, applies the partial patch, revalidates and
  clamps times, sets `edited: true`, keeps the existing id, writes whichever
  file held it. AI findings are editable too.
- **Tick as checked**: low-confidence snags carry a tick control (a sibling of
  the row button, like the library's delete ×); ticking sends
  `PATCH {reviewed: true}` through the same endpoint. A reviewed-only patch
  does **not** set `edited` — it's a sign-off, not an edit. Untick is offered
  on the expanded card. "Mark all as checked" (shown while any snag needs
  checking, behind a confirm Modal) calls
  `POST /api/videos/{id}/findings/mark-reviewed`, which ticks every
  needs-check finding in one write and returns `{marked, findings}`.
- **Delete**: `DELETE /api/videos/{id}/findings/{finding_id}` →
  `app.py delete_finding`: tries `manual.json` first, then model findings in
  `analysis.json`; 404 if in neither.

After each mutation `AnalysisView` just calls `refresh()` (re-fetch) rather
than patching local state.

### 4. Generate a report

1. `AnalyzeBar`'s Report link opens `GET /api/videos/{id}/report` in a new
   tab — unless any snag still needs checking, in which case the click is
   intercepted and a "Snags need checking" Modal explains that the N
   low-confidence snags must be ticked (or "Mark all as checked") first. The
   report cannot be built until all checks are complete.
2. `app.py get_report`: 404 if there is neither an analysis nor manual snags;
   409 ("N low-confidence snags haven't been checked yet — review them in the
   app first.") while any done-status model finding needs checking — this
   backend gate covers direct/bookmarked URLs that bypass the frontend modal.
   Model findings are included only if `analysis.status == "done"`; manual
   findings always. Both are concatenated and sorted by `start_s`.
3. `report.py build_report` renders one self-contained HTML document: header +
   severity counts, a summary table (`_summary_row`), and one card per finding
   (`_card`). Each card embeds a frame grabbed by ffmpeg at the finding's time
   midpoint (`_frame_data_uri`), cached in `frames/<finding_id>.jpg` and
   inlined as a base64 data URI — so the report has no external references and
   prints to PDF as-is.

### 5. Teach a snag type

1. The library toolbar's **Snag types** button switches `App.tsx` to the
   `#snag-types` view (`SnagTypes.tsx`): the list of taught snags (enabled
   toggles, example thumbnails, read-only compiled spec, delete with a
   confirm Modal) and the "Teach a snag type" form — name, "what to look
   for" text, a category picker (existing or "New category…"), and example
   media (up to 4 images or one short video).
2. Submitting sends one multipart `POST /api/taught-snags`
   (`taught_api.create_taught_snag`), which runs a strictly ordered pipeline:
   field caps → duplicate-name check → `teach.prepare_frames` (media → ≤4
   JPEG frames via ffmpeg) → `teach.screen` (a Decisions API predicate that
   must score ≥ 0.8 — a rejection returns 422 with the reason and spends
   nothing further) → `teach.compile_spec` (one astra call distils the text
   + frames into the bounded `DetectionSpec`) → persist under
   `taught_store.REGISTRY_LOCK` (example frames written to
   `data/taught_snags/<id>/`, rolled back on any failure). The response
   carries the compiled spec and the one-off cost.
3. From then on `analysis._run_config()` folds every **enabled** snag's spec
   into each run's system prompt (the fenced data block) and its category
   slug into the response-schema enum. Deleting a snag removes its media but
   keeps its category; a category deletes only when no snag uses it, and
   findings that still reference a deleted category keep the slug (the label
   lookup falls back to a humanised slug).

## Frontend structure

~1000 lines total. No router, no state library — plain `useState` and props.

```
App.tsx                    three views by hash: Library, SnagTypes (#snag-types),
│                          or AnalysisView (#v=<id>)
├── AppHeader              logo + wordmark banner (analysis view only)
├── Library                media-library front page: sticky toolbar (logo, search,
│   │                      sort, "Snag types", "New inspection"), filter chips, card grid
│   │                      (thumbnail, status badge, duration, severity counts,
│   │                      progress strip while analysing); whole page is a drop
│   │                      target; delete w/ confirm Modal
│   ├── UploadZone         useUploader hook (hidden input + sequential upload queue,
│   │                      each item carrying its analyse mode) and the dashed
│   │                      "New inspection" grid tile / empty state
│   ├── AnalyseModal       "Analyse after upload": Auto/Windowed radio cards,
│   │                      Upload & analyse / Upload only / Cancel
│   └── Modal              (delete confirmation)
├── SnagTypes              taught-snags manager (#snag-types): list with enabled
│   │                      toggles ("x of 20 enabled"), example thumbnails,
│   │                      read-only compiled specs, delete w/ confirm Modal;
│   │                      "Teach a snag type" form (name, what-to-look-for text,
│   │                      category picker + "New category…", example media) with
│   │                      upload/compile progress and the screening refusal
│   │                      shown inline
└── AnalysisView           ALL analysis-screen state lives here (see below)
    ├── AnalyzeBar         top bar: back, status/progress label, findings count,
    │   │                  Report link (gated by the "Snags need checking"
    │   │                  Modal while unticked low-confidence snags exist),
    │   │                  Analyse/Re-analyse button
    │   └── AnalyseModal   mode choice; the re-analyse variant carries the
    │                      replace-findings/cost warning
    ├── VideoPlayer        <video> wrapper; reports currentTime upward
    │   └── TimelineStrip  clickable severity markers under the player
    └── FindingsPanel      findings list + "+ Add snag"; filter chips (severity,
        │                  Needs check, AI/Manual) and sort (time / severity /
        │                  confidence); "Mark all as checked" button (confirm
        │                  Modal) while any snag needs checking; running-progress
        │                  card
        ├── SnagForm       shared create/edit form (times as mm:ss via format.ts)
        └── FindingCard    one row: severity dot, chips, time range; while a snag
                           needs checking (low confidence, unticked): "Check · N%"
                           tag, violet outline, and a tick control (sibling of the
                           row button; untick offered on the expanded card);
                           expands to detail (description, reasoning, location,
                           confidence as the number only) with Edit/Delete
```

- **State lives in `AnalysisView`**: `analysis`, `manual`, `currentTime`, the
  `videoRef`, and all mutation handlers. Children are presentational and call
  back up. The combined findings list (`analysis.findings + manual`, sorted by
  `start_s`) is derived on every render.
- **Polling model**: `AnalysisView` fetches once on mount, then `setInterval`
  every 2000 ms while `analysis.status` is in
  `{pending, uploading, analyzing, merging, verifying}`. Poll failures are
  swallowed (keep last state). There is no WebSocket/SSE.
- **Seek-on-click**: `VideoPlayer` exposes the raw `<video>` element through a
  ref owned by `AnalysisView`; clicking a `FindingCard` row calls
  `onSeek(finding.start_s)` which sets `videoRef.current.currentTime`.
  Conversely the player's `onTimeUpdate` feeds `currentTime` back so the card
  whose range contains the playhead gets the `active` highlight.
- **Modal convention**: all confirmations use `components/Modal.tsx` (overlay +
  card, Escape or overlay-click cancels) — never `window.confirm`/`alert`.
  Current uses: delete video (Library), analyse-mode choice (`AnalyseModal`,
  built on `Modal`, used by both Library and AnalyzeBar), "Mark all as
  checked" confirmation (FindingsPanel), the "Snags need checking" report
  gate (AnalyzeBar), and the taught-snag delete confirmation (SnagTypes).
- `api.ts` is the only fetch layer (typed wrappers, error `detail`
  extraction); `format.ts` holds `formatTime`/`parseTime`/`humanizeCategory`
  (label lookup with a humanised-slug fallback); `categories.ts` caches
  `GET /api/categories` behind the `useCategories()` hook, with a hardcoded
  builtin fallback so the UI renders even if the fetch fails.

## Key design decisions

- **No database.** State is JSON sidecar files next to each video. One
  inspector, local tool, small data — files are debuggable (open them in an
  editor), trivially portable, and deleting a video is `rm -rf` of one
  directory (`store.delete_video`). The cost: whole-file rewrites, no
  transactions (fine for a single process with a per-analysis lock).
- **One OpenAI upload per video, cached in `meta.json`.** Uploading a video is
  the slow, large transfer; `openai_file_id` is cached so re-analyses and
  windowed mode reuse the same server-side file. Deleting a video also deletes
  the OpenAI file (best-effort, in `app.delete_video`).
- **Windowed mode is prompt-level, not ffmpeg-level.** Windows are expressed
  as "inspect ONLY the segment from X to Y" in the user prompt
  (`prompt.user_prompt`), against the same full uploaded file — no splitting,
  re-encoding, or extra uploads. Timestamps come back in whole-video
  coordinates and get clamped to the window server-side. Trade-off: you pay
  input tokens for the full video context per window, and trust the model to
  respect the range.
- **Heuristic merge.** Overlap dedup is same `category` + any time-range
  overlap, merged to fixpoint (`merge.py`) — no embedding/LLM similarity. Cheap
  and predictable; it will occasionally merge two distinct same-category
  defects seen in the same seconds.
- **Confidence is verified, not self-reported.** The model still reports a 0–1
  `confidence` per finding (prompted in the system prompt, used by
  `merge._merge_pair` to pick which duplicate's text wins), but a self-grade
  from the pass that produced the finding can't catch its own hallucinations.
  So after the merge a second, independent pass (`verify.py`, OpenAI Decisions
  API, `gpt-6-luna`) scores each finding against frames sampled from its own
  clip and overwrites `confidence` (`verified: true`) — at ~$0.001 per video,
  because Decisions input is 80× cheaper than astra and its output is free.
  The verifier prompt is deliberately strict and sees only title, location and
  description (no severity/category/reasoning — non-visual metadata only
  anchors it). A finding **needs checking** when `source == "model"`,
  `confidence < 0.6` (`LOW_CONFIDENCE`, defined in `models.py` and mirrored in
  `api.ts`) and `reviewed` is false; the UI flags it, a human ticks it to
  sign it off (`reviewed: true`), and the report refuses to build (frontend
  modal + backend 409) until every such snag is ticked. A new verified score
  resets `reviewed` — fresh evidence invalidates an old sign-off. Trade-off:
  frames are sampled stills, so motion-only defects (flicker, drips) may
  score low. Manual snags keep a fixed `confidence: 1.0` and are never
  verified or gated. `SIGHTLINE_VERIFY=0` disables the automatic pass.
- **Taught snags: compile, don't quote.** Teaching puts user-authored text on
  the path into analysis prompts — a prompt-injection surface — so raw
  submissions never get there. A Decisions-API predicate screens every
  submission first (score < 0.8 or a refusal → 422, nothing persisted,
  nothing spent on astra); an astra call then compiles it into a bounded,
  purely descriptive `DetectionSpec` (strict schema, 400-char fields,
  truncated rather than re-requested); and only that spec — rendered inside a
  fenced data block appended after every fixed prompt section, with snag
  names and category labels never appearing outside the fence (the taxonomy
  lists taught categories as bare `[a-z0-9_]` slugs) — reaches the model.
  Categories became data for the same feature: `Finding.category` is a plain
  slug string, so deleting a taught category can't make old sidecars
  unreadable, and the per-run registry snapshot (`analysis._run_config`)
  keeps every window's prompt identical and immune to mid-run edits. The spec
  is read-only in the UI; changing a taught snag means delete + re-teach, so
  nothing hand-edited ever slips past the screen.
- **Stale-status recovery is implicit.** If the process dies mid-analysis,
  `analysis.json` is left with a running status; `app.analysis_running` treats
  a running status without a live `asyncio.Task` as not-running, so a new
  analysis can simply be started over it.
