"""Second-pass confidence scoring via the OpenAI Decisions API (gpt-6-luna).

Each model finding becomes one predicate question carrying frames sampled from
its time range; the answer's probability becomes the finding's confidence.
"""

import asyncio
import base64
import logging
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import store
from models import Finding, Usage
from openai_client import _cached_tokens, add_usage, client

logger = logging.getLogger(__name__)

MODEL = "gpt-6-luna"
PRICE_INPUT = 0.10  # $/1M input tokens; output tokens are not charged
PRICE_CACHED_INPUT = 0.01  # $/1M cached input tokens
MAX_QUESTIONS_PER_REQUEST = 400
MAX_FRAMES = 4
FRAME_WIDTH = 768
FRAME_WORKERS = 4

SHARED_CONTEXT = """\
You are a strict visual verifier for property snagging inspections. Each \
question describes one reported defect and attaches frames sampled from the \
moment it was reported. Examine every frame. The description tells you what \
to look for and where in the shot. Give the probability that the described \
defect is actually present in at least one of the attached frames. The defect \
must be visible in the pixels; do not credit the report itself. Normal \
condition, furniture, clutter, shadows, reflections and compression \
artefacts are not defects."""


class VerifyError(Exception):
    """verify_findings() failed; `usage` holds tokens already consumed."""

    def __init__(self, cause: Exception, usage: Usage) -> None:
        super().__init__(f"{type(cause).__name__}: {cause}")
        self.usage = usage


def extract_frames(
    video_path: Path,
    start_s: float,
    end_s: float,
    *,
    max_frames: int = MAX_FRAMES,
    width: int = FRAME_WIDTH,
) -> list[bytes]:
    """JPEG frames evenly spaced across [start_s, end_s] inclusive."""
    span = max(end_s - start_s, 0.0)
    if span == 0:
        times = [start_s]
    elif span < 2:
        times = [start_s, end_s]
    else:
        times = [start_s + i * span / (max_frames - 1) for i in range(max_frames)]
    ffmpeg = store.require_tool(store.FFMPEG, "ffmpeg")
    frames: list[bytes] = []
    for t in times:
        try:
            result = subprocess.run(
                [
                    ffmpeg, "-v", "error",
                    "-ss", f"{max(t, 0.0):.3f}", "-i", str(video_path),
                    "-frames:v", "1", "-vf", f"scale={width}:-2", "-q:v", "5",
                    "-f", "image2", "pipe:1",
                ],
                capture_output=True,
                timeout=30,
            )
        except subprocess.TimeoutExpired:
            logger.warning("frame extraction timed out at %.2fs in %s", t, video_path.name)
            continue
        if result.returncode == 0 and result.stdout:
            frames.append(result.stdout)
        else:
            logger.warning(
                "frame extraction failed at %.2fs in %s: %s",
                t, video_path.name, (result.stderr or b"").decode()[:200],
            )
    return frames


def _extract_all(video_path: Path, findings: list[Finding]) -> dict[str, list[bytes]]:
    with ThreadPoolExecutor(max_workers=FRAME_WORKERS) as pool:
        jobs = {
            f.id: pool.submit(extract_frames, video_path, f.start_s, f.end_s)
            for f in findings
        }
        return {fid: job.result() for fid, job in jobs.items()}


def _question(finding: Finding, frames: list[bytes]) -> dict:
    text = (
        f"Defect to look for: {finding.title}\n"
        f"Where to look: {finding.location_hint}\n"
        f"What it looks like: {finding.description}\n"
        "The described defect is actually present in the attached frames."
    )
    parts: list[dict] = [{"type": "input_text", "text": text}]
    parts += [
        {
            "type": "input_image",
            "image_url": "data:image/jpeg;base64,"
            + base64.b64encode(frame).decode("ascii"),
            "detail": "low",
        }
        for frame in frames
    ]
    return {"type": "predicate", "name": finding.id, "instructions": parts}


def _usage(resp) -> Usage:
    u = resp.usage
    cached = min(_cached_tokens(u), u.input_tokens)
    cost = ((u.input_tokens - cached) * PRICE_INPUT + cached * PRICE_CACHED_INPUT) / 1e6
    return Usage(
        input_tokens=u.input_tokens,
        output_tokens=u.output_tokens,
        cached_tokens=cached,
        est_cost_usd=cost,
    )


async def verify_findings(
    video_id: str, findings: list[Finding]
) -> tuple[dict[str, float], Usage]:
    """Score model findings; returns {finding_id: probability} and usage.

    Findings whose frames could not be extracted, or whose question was
    refused, are left out of the result. Raises VerifyError on API failure,
    carrying the usage consumed so far.
    """
    model_findings = [f for f in findings if f.source == "model"]
    total = Usage()
    if not model_findings:
        return {}, total

    video = store.video_path(video_id)
    frames_by_id = await asyncio.to_thread(_extract_all, video, model_findings)
    questions = [
        _question(f, frames_by_id[f.id]) for f in model_findings if frames_by_id[f.id]
    ]
    for f in model_findings:
        if not frames_by_id[f.id]:
            logger.warning("finding %s: no frames extracted, left unverified", f.id)
    if not questions:
        return {}, total

    scores: dict[str, float] = {}
    for i in range(0, len(questions), MAX_QUESTIONS_PER_REQUEST):
        chunk = questions[i : i + MAX_QUESTIONS_PER_REQUEST]
        started = time.monotonic()
        try:
            resp = await client().decisions.create(
                model=MODEL,
                input=SHARED_CONTEXT,
                questions=chunk,
            )
        except Exception as e:
            logger.error("verification request failed for video %s: %s", video_id, e)
            raise VerifyError(e, total) from e
        usage = _usage(resp)
        total = add_usage(total, usage)
        logger.info(
            "verification request for video %s: %d question(s), %.1fs, "
            "%d in (%d cached) tokens, $%.4f",
            video_id, len(chunk), time.monotonic() - started,
            usage.input_tokens, usage.cached_tokens, usage.est_cost_usd,
        )
        for answer in resp.answers:
            kind = getattr(answer, "type", None)
            name = getattr(answer, "name", None) or ""
            if kind == "predicate":
                scores[name] = min(max(float(answer.probability), 0.0), 1.0)
            elif kind == "refusal":
                logger.warning("verification refused for finding %s", name)
            else:
                logger.warning("unexpected answer type %r for finding %s", kind, name)
    return scores, total
