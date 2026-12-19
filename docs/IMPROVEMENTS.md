# Improvement backlog

From a code sweep on 2026-12-18 (two independent review passes: UI/UX and optimization). Effort tags: S/M/L.

## Bugs (fix first)

1. **Finding-id collisions** (S) — `merge.py` ids are `sha1(category + round(start_s,1))[:10]`; two same-category findings starting within 0.1s share an id → duplicate React keys (a card silently dropped), PATCH/DELETE hit the wrong finding, wrong cached report frame. Windowed mode persists raw pre-merge findings mid-run, making collisions likelier. Fix: include title in the hash or use uuid4. — **FIXED**: id now hashes source + category + title + start, with deterministic `-N` suffixing on residual collisions (`merge.dedupe_ids`) applied to every persisted list.
2. **Non-atomic JSON writes / uncoordinated writers** (S) — `store.write_analysis` is truncate-then-write; the 2s poll can read partial JSON → 500. Finding edit/delete during a windowed run does read-modify-write outside the pipeline's lock → a user edit mid-run can be lost or a deleted finding resurrected by the next window flush. Fix: tmp-file + `os.replace`, and 409 finding mutations while analysis is running (or share the lock). — **FIXED**: all sidecar writes are tmp-file + `os.replace`; PATCH/DELETE of model findings return 409 during a run (manual findings stay editable).
3. **Cost under-reporting on failures** (S) — tokens from failed windows and failed direct runs are discarded (`analyze()` raises without returning accumulated usage), so `est_cost_usd` understates real spend. Fix: attach usage to the exception / accumulate on failure. — **FIXED**: `analyze()` raises `AnalyzeError` carrying accumulated usage, which the pipeline folds into `Analysis.usage` for failed windows and failed direct runs.
4. **Boundary-straddling duplicates** (S) — merge requires strictly overlapping ranges, but timestamps are clamped to windows, so a defect spanning a window boundary becomes (…,90) and (90,…): touching, not overlapping → reported twice. Fix: merge same-category findings with gap ≤ ~2s. — **FIXED**: merge rule is now same category AND gap ≤ 2.0 s (`MERGE_GAP_S`), covering overlap, touch, and near-touch.

## UX improvements

1. **Finding markers on the video timeline** (L) — severity-colored, clickable marker strip under the player, synced with the active-finding highlight. Highest-impact single feature for the review loop. — DONE (`TimelineStrip`: width-matched to the rendered video via ResizeObserver, greedy ≤3-lane stacking for overlaps, click seeks + expands + scrolls the card into view, playhead line, active marker ringed)
2. **Filter/sort the findings list** (M) — severity/category/source chips + time-vs-severity sort; the fields are already on every finding. — DONE (severity chips All/High/Medium/Low, AI/Manual toggles when manual findings exist, time/severity sort; drives both the list and the timeline markers; header summary stays unfiltered; category filter deliberately left out to keep the row compact)
3. **Finding delete: confirm + error surfacing** (S) — one click permanently deletes with no confirm (against the app's own modal convention) and failures are silent. — DONE
4. **Modal focus management** (M) — no focus trap/restore; keyboard focus stays behind the overlay. — DONE (focus moves to the cancel/least-destructive control on open, Tab/Shift+Tab cycle within the card, focus restored on close; `role="dialog"`, `aria-modal`, `aria-labelledby` wired to the title)
5. **"Use current time" buttons in the snag form** (S) — capture start/end from the playhead instead of typing mm:ss; validate end ≤ duration client-side. — DONE
6. **Severity is color-only** (S) — add aria-label/title (and ideally text) to the severity dot for colorblind/screen-reader users. — DONE (title + aria-label)
7. **Collapsing a card shouldn't seek** (S) — row click always seeks, including on collapse, yanking the playhead back. — DONE
8. **Library badges go stale** (S) — "Analyzing" never becomes "Analyzed" without reload; poll while a run is active. — DONE
9. **Upload progress + multi-file handling** (M) — only a pulsing label for potentially huge files; extra dropped files silently ignored. — DONE (XHR upload with real progress; sequential queue — tile shows bar, "Uploading <name>… N%" and "i of n"; per-file errors shown on the tile with dismiss, queue continues; input and drop target accept multiple files)
10. **Report tab blank while frames render** (M) — see optimization #3; or pre-warm frames at analysis completion.
11. **Keyboard navigation** (M) — j/k or arrows through findings, Enter to expand/seek; auto-scroll active card during playback. — DONE (j/k + arrows move an accent-ringed cursor through the visible list, Enter expands + seeks, Escape collapses; keys ignored in form fields and open modals; playback auto-scrolls the active card unless the pointer is over the panel)
12. **URL state** (M) — refresh dumps you to the library; Back exits the app. Put the video id in the hash. — DONE (#v=<id>, no router: select pushes, back/delete clears, hashchange drives view, stale ids fall back to the library and clear the hash)
13. **Explain analysis modes + cost hint in UI** (S); **"Analyze" → "Re-analyze" label when re-running** (S); **startAnalysis should surface backend error detail** (S). — DONE (all three)

## UI improvements

1. **Severity count summary in findings header** (S) — "3 high · 5 medium · 6 low". — DONE
2. **Don't dim freshly streamed findings during a run** (S) — dim only pre-existing ones on re-analysis. — DONE (dimming removed entirely; in-progress card kept)
3. **Errors wrap instead of truncating in the top bar** (S). — DONE
4. **Report title/header should include video name + date** (S) — also sets the printed PDF filename. — DONE (`<title>` is "Sightline report — <video name>"; header carries name + generation date)
5. **Anchor report summary rows to their detail cards** (S). — DONE (row titles link to `#<finding_id>`; cards carry matching ids)
6. **Show confidence subtly in expanded AI cards** (S) — collected but never shown; useful for deciding what to double-check. — **DONE, superseded (2026-12-19):** confidence is now *verified* by a second pass (OpenAI Decisions API, `gpt-6-luna`, frames + description per finding, ~$0.001/video — see `backend/verify.py` and BACKEND.md) rather than self-reported, and is shown in expanded cards ("Confidence N%") with a "Check · N%" tag + violet outline, a tick-as-checked control (`reviewed`), a "Needs check" filter chip, a By-confidence sort, and a report gate (modal + 409) until every flagged snag under 0.6 is ticked.
7. **Name the video in the delete-video modal** (S — DONE); **raise the delete-× base contrast** (S — invisible on touch devices — DONE); **unify Analyse/Analyze spelling** (S — DONE, UK English in user-facing copy); **"Resolved / initials" sign-off column in the report table** (S — makes the printout usable on site — DONE, empty bordered box per summary row).

## Optimizations

1. **Cached-token pricing** (S) — all window requests share an identical prefix (system prompt + video reference), so OpenAI prompt-cache discounts likely apply; the estimator ignores `cached_tokens` and overstates cost. One-line read + tier math. — DONE (cached input tokens read defensively from the usage object, billed at 10% of the applicable input rate; `Usage.cached_tokens` added, default 0)
2. **Parallelize/pre-warm report frame extraction** (S) — N sequential ffmpeg spawns on first report request ≈ 5–15s for a big report; thread-pool them and/or pre-extract when analysis completes. — DONE (both: `report.warm_frames` extracts missing frames with a 4-worker pool, and the pipeline fire-and-forgets it when a run reaches "done")
3. **Generate thumbnails at upload, not first request** (S) — a fresh library fires one ffmpeg per video on load; guard `-ss 1` for sub-1s videos. — DONE (`store.generate_thumb` at upload, seek `min(1, duration/2)`; lazy on-request fallback kept)
4. **Reasoning effort configurable** (S) — hardcoded "medium" per window; reasoning tokens bill as output. Try "low" for windowed (narrow perception task), keep "medium" for direct. — DONE (`SIGHTLINE_REASONING_EFFORT` env var, low/medium/high, default medium — applies to both modes; no behavior change by default)
5. **Frontend render hygiene** (S) — timeupdate fires ~4Hz → full findings-panel re-render during playback; memoize FindingCard, useMemo the sorted list, quantize currentTime. — DONE
6. **tasks dict cleanup** (S) — add a done-callback to pop completed tasks. — DONE (pops only if the slot still holds that same task)
7. **Event-loop hygiene** (S) — `shutil.rmtree` of multi-GB dirs and per-window JSON writes run on the event loop; wrap in `asyncio.to_thread`. — DONE (delete + all pipeline/async-handler sidecar writes wrapped at the call sites; store functions stay sync)
8. **Poll efficiency** (S/M) — ETag/304 on the analysis poll; pause polling in hidden tabs.
9. **Window plan tuning** (S) — stride 75/90 means 20% of footage is read twice; measured: a window costs ~19k input tokens vs 35k for a full direct pass, so windows do NOT re-bill the whole video, but 120s/10s would still cut request count ~30% on long videos. Watch recall.
10. **Batch API opt-in** (M/L) — half price for non-interactive "overnight" runs; trades away live streaming results.
11. **Bundle size: leave alone** — 233KB (~75KB gz) is essentially react-dom; not worth the effort for a local tool.

## Known limits (documented, not scheduled)

- Heuristic merge can collapse two genuinely distinct same-category defects in one overlapping span.
- ~~Upload has no max-size limit~~ — **FIXED**: 500 MB cap (env `SIGHTLINE_MAX_UPLOAD_MB`), enforced while streaming to disk with HTTP 413; the limit is served in `GET /api/videos` and checked client-side before enqueueing, and shown in the upload tile.
- ~~temp file can leak if probe raises unexpectedly~~ — **FIXED**: the upload handler removes the partial temp file in a `finally` on every failure path, and `store.create_video` rolls back the freshly created video directory on any exception.
