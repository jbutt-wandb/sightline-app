"""Analysis pipeline: OpenAI video understanding -> merged snagging findings."""

import asyncio
import logging
import os

import openai_client
import prompt
import report
import store
import taught_store
import verify
from merge import dedupe_ids, finding_id, merge_findings
from models import Analysis, Finding, Progress, Usage
from openai_client import FindingDraft

logger = logging.getLogger(__name__)

WINDOW_S = 90.0
OVERLAP_S = 15.0
MIN_LAST_WINDOW_S = 30.0

_prewarm_tasks: set[asyncio.Task] = set()


def verification_enabled() -> bool:
    """SIGHTLINE_VERIFY env var; defaults to on."""
    raw = os.environ.get("SIGHTLINE_VERIFY", "1").strip().lower()
    if raw in ("1", "true", "yes", "on", ""):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    logger.warning("SIGHTLINE_VERIFY=%r is not a boolean; verification stays on", raw)
    return True


async def _verify_stage(video_id: str, analysis: Analysis, *, force: bool = False) -> None:
    """Score model findings via the Decisions API; never fails the analysis."""
    if not force and not verification_enabled():
        logger.info("video %s: verification disabled (SIGHTLINE_VERIFY)", video_id)
        return
    if not any(f.source == "model" for f in analysis.findings):
        return
    analysis.status = "verifying"
    await asyncio.to_thread(store.write_analysis, video_id, analysis)
    try:
        scores, usage = await verify.verify_findings(video_id, analysis.findings)
    except verify.VerifyError as e:
        logger.warning("video %s: verification failed, keeping self-reported confidence: %s", video_id, e)
        analysis.usage = openai_client.add_usage(analysis.usage, e.usage)
        return
    except Exception as e:
        logger.warning("video %s: verification failed, keeping self-reported confidence: %s", video_id, e)
        return
    for f in analysis.findings:
        if f.id in scores:
            f.confidence = scores[f.id]
            f.verified = True
            f.reviewed = False  # a new score invalidates an earlier sign-off
    analysis.usage = openai_client.add_usage(analysis.usage, usage)
    logger.info(
        "video %s: verified %d of %d findings",
        video_id, len(scores), sum(f.source == "model" for f in analysis.findings),
    )


async def run_verification(video_id: str) -> None:
    """Re-score an existing completed analysis (POST /verify background task)."""
    analysis = store.read_analysis(video_id)
    if analysis is None:
        return
    try:
        await _verify_stage(video_id, analysis, force=True)
    finally:
        analysis.status = "done"
        await asyncio.to_thread(store.write_analysis, video_id, analysis)


def _prewarm_report_frames(video_id: str, findings: list[Finding]) -> None:
    """Fire-and-forget frame extraction so the first report request is instant."""

    async def warm() -> None:
        try:
            await asyncio.to_thread(report.warm_frames, video_id, findings)
        except Exception as e:
            logger.warning("report frame pre-warm failed for video %s: %s", video_id, e)

    task = asyncio.create_task(warm())
    _prewarm_tasks.add(task)
    task.add_done_callback(_prewarm_tasks.discard)


async def run_analysis(video_id: str, mode: str) -> None:
    logger.info("analysis started for video %s (mode=%s)", video_id, mode)
    try:
        if mode == "windowed":
            await _run_windowed(video_id)
        else:
            await _run_direct(video_id)
    except Exception as e:
        logger.error("analysis failed for video %s: %s: %s", video_id, type(e).__name__, e)
        analysis = store.read_analysis(video_id) or Analysis(status="error", mode=mode)
        if isinstance(e, openai_client.AnalyzeError):
            analysis.usage = openai_client.add_usage(analysis.usage, e.usage)
            analysis.error = str(e)
        else:
            analysis.error = f"{type(e).__name__}: {e}"
        analysis.status = "error"
        await asyncio.to_thread(store.write_analysis, video_id, analysis)


async def _ensure_uploaded(video_id: str, analysis: Analysis) -> str:
    meta = store.get_meta(video_id)
    if meta.openai_file_id:
        logger.info(
            "video %s: reusing cached OpenAI file %s", video_id, meta.openai_file_id
        )
        return meta.openai_file_id
    analysis.status = "uploading"
    await asyncio.to_thread(store.write_analysis, video_id, analysis)
    meta.openai_file_id = await openai_client.upload_video(store.video_path(video_id))
    await asyncio.to_thread(store.save_meta, meta)
    return meta.openai_file_id


def _to_finding(draft: FindingDraft, lo: float, hi: float) -> Finding:
    """Materialize a draft, clamping timestamps to [lo, hi] and confidence to [0, 1]."""
    start_s = min(max(draft.start_s, lo), hi)
    end_s = min(max(draft.end_s, start_s), hi)
    return Finding(
        id=finding_id(draft.category, draft.title, start_s),
        start_s=start_s,
        end_s=end_s,
        confidence=min(max(draft.confidence, 0.0), 1.0),
        **draft.model_dump(exclude={"start_s", "end_s", "confidence"}),
    )


def _run_config() -> tuple[str, list[str]]:
    """(instructions, category slugs) snapshotted once per run, so every window
    shares one prompt string and mid-run registry edits can't affect the run."""
    reg = taught_store.load()
    instructions = prompt.build_system(
        taught_store.all_categories(reg), taught_store.enabled_snags(reg)
    )
    return instructions, taught_store.category_slugs(reg)


def _windows(duration_s: float) -> list[tuple[float, float]]:
    """90s windows with 15s overlap covering [0, duration]; a would-be final
    window shorter than 30s is folded into the previous one instead."""
    windows: list[tuple[float, float]] = []
    start = 0.0
    while start + WINDOW_S < duration_s:
        windows.append((start, start + WINDOW_S))
        start += WINDOW_S - OVERLAP_S
    if windows and duration_s - start < MIN_LAST_WINDOW_S:
        windows[-1] = (windows[-1][0], duration_s)
    else:
        windows.append((start, duration_s))
    return windows


async def _run_direct(video_id: str) -> None:
    meta = store.get_meta(video_id)
    analysis = store.read_analysis(video_id) or Analysis(status="pending", mode="direct")
    file_id = await _ensure_uploaded(video_id, analysis)
    analysis.status = "analyzing"
    await asyncio.to_thread(store.write_analysis, video_id, analysis)

    instructions, categories = _run_config()
    drafts, usage = await openai_client.analyze(
        file_id, prompt.user_prompt(meta.duration_s),
        instructions=instructions, categories=categories,
    )
    analysis.findings = merge_findings(
        [_to_finding(d, 0.0, meta.duration_s) for d in drafts]
    )
    analysis.usage = usage
    await _verify_stage(video_id, analysis)
    analysis.status = "done"
    await asyncio.to_thread(store.write_analysis, video_id, analysis)
    _prewarm_report_frames(video_id, analysis.findings)
    logger.info(
        "analysis done for video %s: %d finding(s), $%.4f",
        video_id, len(analysis.findings), analysis.usage.est_cost_usd,
    )


async def _run_windowed(video_id: str) -> None:
    meta = store.get_meta(video_id)
    analysis = store.read_analysis(video_id) or Analysis(status="pending", mode="windowed")
    file_id = await _ensure_uploaded(video_id, analysis)
    instructions, categories = _run_config()
    windows = _windows(meta.duration_s)
    logger.info(
        "video %s: window plan = %d windows over %.1fs: %s",
        video_id, len(windows), meta.duration_s,
        [f"{lo:.0f}-{hi:.0f}" for lo, hi in windows],
    )
    analysis.status = "analyzing"
    analysis.progress = Progress(windows_total=len(windows))
    await asyncio.to_thread(store.write_analysis, video_id, analysis)

    semaphore = asyncio.Semaphore(3)
    lock = asyncio.Lock()
    failed = 0

    async def run_window(window: tuple[float, float]) -> None:
        nonlocal failed
        lo, hi = window
        label = f"window {lo:.0f}-{hi:.0f}s"
        text = prompt.user_prompt(meta.duration_s, window=window)
        drafts: list[FindingDraft] | None = None
        spent = Usage()
        async with semaphore:
            for attempt in range(2):  # one retry per window
                try:
                    drafts, usage = await openai_client.analyze(
                        file_id, text, label,
                        instructions=instructions, categories=categories,
                    )
                    spent = openai_client.add_usage(spent, usage)
                    break
                except Exception as e:
                    drafts = None
                    if isinstance(e, openai_client.AnalyzeError):
                        spent = openai_client.add_usage(spent, e.usage)
                    if attempt == 0:
                        logger.warning("%s: attempt failed, retrying: %s", label, e)
                    else:
                        logger.error("%s: failed after retry: %s", label, e)
        async with lock:
            if drafts is None:
                failed += 1
            else:
                analysis.findings = dedupe_ids(
                    analysis.findings + [_to_finding(d, lo, hi) for d in drafts]
                )
            analysis.usage = openai_client.add_usage(analysis.usage, spent)
            analysis.progress.windows_done += 1
            analysis.progress.current_range = window
            await asyncio.to_thread(store.write_analysis, video_id, analysis)

    await asyncio.gather(*(run_window(w) for w in windows))

    if failed == len(windows):
        logger.error("analysis failed for video %s: all %d windows failed", video_id, failed)
        analysis.status = "error"
        analysis.error = "all windows failed"
        await asyncio.to_thread(store.write_analysis, video_id, analysis)
        return

    analysis.status = "merging"
    await asyncio.to_thread(store.write_analysis, video_id, analysis)
    analysis.findings = merge_findings(analysis.findings)
    analysis.error = f"{failed} of {len(windows)} windows failed" if failed else None
    analysis.progress.current_range = None
    await _verify_stage(video_id, analysis)
    analysis.status = "done"
    await asyncio.to_thread(store.write_analysis, video_id, analysis)
    _prewarm_report_frames(video_id, analysis.findings)
    logger.info(
        "analysis done for video %s: %d finding(s), %d/%d windows failed, $%.4f",
        video_id, len(analysis.findings), failed, len(windows),
        analysis.usage.est_cost_usd,
    )
