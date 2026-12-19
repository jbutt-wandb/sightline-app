import asyncio
import logging
import os
import tempfile
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import openai_client
import report
import store
import taught_api
import taught_store
from analysis import run_analysis, run_verification
from merge import finding_id as make_finding_id
from models import (
    LOW_CONFIDENCE,
    Analysis,
    Finding,
    Progress,
    Severity,
    SeverityCounts,
    VideoInfo,
    VideoMeta,
)

logger = logging.getLogger(__name__)

MEDIA_TYPES = {
    "mp4": "video/mp4",
    "mov": "video/quicktime",
    "webm": "video/webm",
    "mkv": "video/x-matroska",
}
ANALYSIS_RUNNING_DETAIL = "Analysis is running — findings can be edited when it finishes"
DEFAULT_MAX_UPLOAD_MB = 500

tasks: dict[str, asyncio.Task] = {}


def setup_logging() -> None:
    """Root handler for our loggers; uvicorn's own loggers keep their handlers."""
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)-8s %(name)s: %(message)s",
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    load_dotenv(store.REPO_ROOT / ".env")
    setup_logging()
    logger.info("Sightline backend starting (data dir: %s)", store.DATA_DIR)
    store.migrate_loose_files()
    taught_store.init()
    yield


app = FastAPI(title="Sightline", lifespan=lifespan)

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


@app.middleware("http")
async def localhost_guard(request: Request, call_next):
    """Single-user local tool: refuse non-local Hosts (DNS rebinding) and
    cross-origin writes (drive-by POSTs from pages on other sites)."""
    if (request.url.hostname or "") not in LOCAL_HOSTS:
        return JSONResponse({"detail": "Sightline serves localhost only"}, status_code=400)
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("origin")
        if origin and (urlsplit(origin).hostname or "") not in LOCAL_HOSTS:
            return JSONResponse(
                {"detail": "cross-origin requests are not allowed"}, status_code=403
            )
    return await call_next(request)


def get_meta_or_404(video_id: str) -> VideoMeta:
    try:
        return store.get_meta(video_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="video not found")


def uploaded_at(meta: VideoMeta) -> str:
    if meta.created_at:
        return meta.created_at
    try:
        mtime = (store.VIDEOS_DIR / meta.id / f"source.{meta.ext}").stat().st_mtime
    except OSError:
        return ""
    return datetime.fromtimestamp(mtime, timezone.utc).isoformat()


def to_info(meta: VideoMeta) -> VideoInfo:
    analysis = store.read_analysis(meta.id)
    findings = (analysis.findings if analysis else []) + store.read_manual(meta.id)
    counts = SeverityCounts()
    for f in findings:
        setattr(counts, f.severity, getattr(counts, f.severity) + 1)
    progress = analysis.progress if analysis else Progress()
    return VideoInfo(
        id=meta.id,
        name=meta.name,
        duration_s=meta.duration_s,
        width=meta.width,
        height=meta.height,
        analysis_status=analysis.status if analysis else "none",
        uploaded_at=uploaded_at(meta),
        findings_total=len(findings),
        severity_counts=counts,
        windows_done=progress.windows_done,
        windows_total=progress.windows_total,
    )


def max_upload_mb() -> int:
    raw = os.environ.get("SIGHTLINE_MAX_UPLOAD_MB", "")
    if raw:
        try:
            value = int(raw)
        except ValueError:
            value = 0
        if value > 0:
            return value
        logger.warning(
            "ignoring invalid SIGHTLINE_MAX_UPLOAD_MB=%r (want a positive integer)", raw
        )
    return DEFAULT_MAX_UPLOAD_MB


class VideoList(BaseModel):
    videos: list[VideoInfo]
    max_upload_mb: int


@app.get("/api/videos")
def list_videos() -> VideoList:
    return VideoList(
        videos=[to_info(m) for m in store.list_videos()],
        max_upload_mb=max_upload_mb(),
    )


@app.post("/api/videos")
def upload_video(file: UploadFile) -> VideoInfo:
    limit_mb = max_upload_mb()
    limit = limit_mb << 20

    def too_big(size_bytes: int) -> HTTPException:
        mb = round(size_bytes / (1 << 20))
        logger.warning("upload rejected (%s): %d MB > %d MB limit", file.filename, mb, limit_mb)
        return HTTPException(
            status_code=413, detail=f"File is {mb} MB — the limit is {limit_mb} MB"
        )

    if file.size is not None and file.size > limit:
        raise too_big(file.size)
    suffix = Path(file.filename or "upload.mp4").suffix
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
            tmp_path = Path(tmp.name)
            written = 0
            while chunk := file.file.read(1 << 20):
                written += len(chunk)
                if written > limit:
                    raise too_big(file.size or written)
                tmp.write(chunk)
        try:
            meta = store.create_video(file.filename or tmp_path.name, tmp_path)
        except store.ProbeError as e:
            logger.warning("upload rejected (%s): %s", file.filename, e)
            raise HTTPException(status_code=400, detail=f"not a valid video: {e}")
        return to_info(meta)
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


@app.delete("/api/videos/{video_id}")
async def delete_video(video_id: str) -> dict[str, bool]:
    meta = get_meta_or_404(video_id)
    task = tasks.pop(video_id, None)
    if task and not task.done():
        task.cancel()
        logger.info("cancelled running analysis task for video %s", video_id)
    if meta.openai_file_id:
        try:
            await openai_client.client().files.delete(meta.openai_file_id)
            logger.info("deleted OpenAI file %s", meta.openai_file_id)
        except Exception as e:
            logger.warning("could not delete OpenAI file %s: %s", meta.openai_file_id, e)
    await asyncio.to_thread(store.delete_video, video_id)
    logger.info("deleted video %s (%s)", video_id, meta.name)
    return {"deleted": True}


@app.get("/api/videos/{video_id}/stream")
def stream_video(video_id: str) -> FileResponse:
    meta = get_meta_or_404(video_id)
    return FileResponse(
        store.video_path(video_id),
        media_type=MEDIA_TYPES.get(meta.ext, "application/octet-stream"),
    )


@app.get("/api/videos/{video_id}/thumbnail")
def get_thumbnail(video_id: str) -> FileResponse:
    meta = get_meta_or_404(video_id)
    thumb = store.thumb_path(video_id)
    if not thumb.is_file() and not store.generate_thumb(video_id, meta.duration_s):
        raise HTTPException(status_code=500, detail="thumbnail generation failed")
    return FileResponse(thumb, media_type="image/jpeg")


class AnalyzeRequest(BaseModel):
    mode: Literal["auto", "direct", "windowed"] = "auto"


def analysis_running(video_id: str) -> bool:
    """Running = a live task for this video. Disk status alone never counts
    (stale after a restart), and the check involves no await, so callers can
    check-and-reserve atomically within one event-loop step."""
    task = tasks.get(video_id)
    return task is not None and not task.done()


@app.post("/api/videos/{video_id}/analyze")
async def start_analysis(video_id: str, body: AnalyzeRequest | None = None) -> Analysis:
    meta = get_meta_or_404(video_id)
    if analysis_running(video_id):
        raise HTTPException(status_code=409, detail="analysis already running")
    requested = (body or AnalyzeRequest()).mode
    mode = requested
    if mode == "auto":
        mode = "windowed" if meta.duration_s > 120 else "direct"
    logger.info(
        "video %s: analysis mode resolved to %s (requested=%s, duration=%.1fs)",
        video_id, mode, requested, meta.duration_s,
    )
    analysis = Analysis(status="pending", mode=mode)

    async def run() -> None:
        await asyncio.to_thread(store.write_analysis, video_id, analysis)
        await run_analysis(video_id, mode)

    # no await between the running-check and this registration: double-POSTs
    # cannot both pass the guard and start duplicate paid runs
    task = asyncio.create_task(run())
    tasks[video_id] = task

    def discard(t: asyncio.Task) -> None:
        if tasks.get(video_id) is t:
            tasks.pop(video_id, None)

    task.add_done_callback(discard)
    return analysis


@app.post("/api/videos/{video_id}/verify")
async def start_verification(video_id: str) -> Analysis:
    get_meta_or_404(video_id)
    analysis = store.read_analysis(video_id)
    if analysis is None or not any(f.source == "model" for f in analysis.findings):
        raise HTTPException(status_code=404, detail="no analysed findings to verify")
    if analysis_running(video_id):
        raise HTTPException(status_code=409, detail="analysis already running")
    analysis.status = "verifying"

    async def run() -> None:
        await asyncio.to_thread(store.write_analysis, video_id, analysis)
        await run_verification(video_id)

    task = asyncio.create_task(run())  # registered before any await, as above
    tasks[video_id] = task

    def discard(t: asyncio.Task) -> None:
        if tasks.get(video_id) is t:
            tasks.pop(video_id, None)

    task.add_done_callback(discard)
    return analysis


class AnalysisResponse(BaseModel):
    analysis: Analysis | None
    manual: list[Finding]


@app.get("/api/videos/{video_id}/analysis")
def get_analysis(video_id: str) -> AnalysisResponse:
    get_meta_or_404(video_id)
    manual = sorted(store.read_manual(video_id), key=lambda f: f.start_s)
    return AnalysisResponse(analysis=store.read_analysis(video_id), manual=manual)


def require_known_category(slug: str) -> None:
    if slug not in taught_store.category_slugs():
        raise HTTPException(status_code=422, detail=f"unknown category {slug!r}")


class ManualFindingRequest(BaseModel):
    title: str
    category: str
    severity: Severity
    description: str
    location_hint: str
    start_s: float
    end_s: float
    reasoning: str = ""


@app.post("/api/videos/{video_id}/findings", status_code=201)
def add_manual_finding(video_id: str, body: ManualFindingRequest) -> Finding:
    meta = get_meta_or_404(video_id)
    require_known_category(body.category)
    if body.start_s > body.end_s:
        raise HTTPException(status_code=400, detail="start_s must be <= end_s")
    start_s = min(max(body.start_s, 0.0), meta.duration_s)
    end_s = min(max(body.end_s, 0.0), meta.duration_s)
    manual = store.read_manual(video_id)
    analysis = store.read_analysis(video_id)
    taken = {f.id for f in manual} | {f.id for f in (analysis.findings if analysis else [])}
    base = make_finding_id(body.category, body.title, start_s, source="manual")
    new_id, n = base, 2
    while new_id in taken:
        new_id = f"{base}-{n}"
        n += 1
    finding = Finding(
        id=new_id,
        start_s=start_s,
        end_s=end_s,
        source="manual",
        confidence=1.0,
        **body.model_dump(exclude={"start_s", "end_s"}),
    )
    manual.append(finding)
    store.write_manual(video_id, manual)
    logger.info("created manual finding %s on video %s (%s)", finding.id, video_id, finding.title)
    return finding


class FindingPatch(BaseModel):
    title: str | None = None
    category: str | None = None
    severity: Severity | None = None
    description: str | None = None
    reasoning: str | None = None
    location_hint: str | None = None
    start_s: float | None = None
    end_s: float | None = None
    reviewed: bool | None = None


@app.patch("/api/videos/{video_id}/findings/{finding_id}")
def edit_finding(video_id: str, finding_id: str, body: FindingPatch) -> Finding:
    meta = get_meta_or_404(video_id)
    updates = body.model_dump(exclude_unset=True)
    analysis = store.read_analysis(video_id)
    manual = store.read_manual(video_id)
    sources = [("manual", manual), ("model", analysis.findings if analysis else [])]
    for source, findings in sources:
        for i, f in enumerate(findings):
            if f.id != finding_id:
                continue
            if source == "model" and analysis_running(video_id):
                raise HTTPException(status_code=409, detail=ANALYSIS_RUNNING_DETAIL)
            if "category" in updates and updates["category"] != f.category:
                # unchanged categories skip validation so findings keeping a
                # deleted category's slug stay editable
                require_known_category(updates["category"])
            data = f.model_dump() | updates
            if data["start_s"] > data["end_s"]:
                raise HTTPException(status_code=400, detail="start_s must be <= end_s")
            data["start_s"] = min(max(data["start_s"], 0.0), meta.duration_s)
            data["end_s"] = min(max(data["end_s"], 0.0), meta.duration_s)
            if set(updates) - {"reviewed"}:  # a reviewed sign-off is not an edit
                data["edited"] = True
            updated = Finding(**data)  # keep the existing id
            if (updated.start_s, updated.end_s) != (f.start_s, f.end_s):
                store.frame_path(video_id, finding_id).unlink(missing_ok=True)
                logger.info(
                    "dropped cached report frame for finding %s (timestamps changed)",
                    finding_id,
                )
            findings[i] = updated
            if source == "model":
                store.write_analysis(video_id, analysis)
            else:
                store.write_manual(video_id, manual)
            logger.info(
                "edited %s finding %s on video %s (fields: %s)",
                source, finding_id, video_id, ", ".join(updates) or "none",
            )
            logger.debug("finding %s after edit: %s", finding_id, updated.model_dump())
            return updated
    raise HTTPException(status_code=404, detail="finding not found")


def needs_check(f: Finding) -> bool:
    return f.source == "model" and f.confidence < LOW_CONFIDENCE and not f.reviewed


class MarkReviewedResponse(BaseModel):
    marked: int
    findings: list[Finding]


@app.post("/api/videos/{video_id}/findings/mark-reviewed")
def mark_all_reviewed(video_id: str) -> MarkReviewedResponse:
    get_meta_or_404(video_id)
    analysis = store.read_analysis(video_id)
    if analysis is None:
        raise HTTPException(status_code=404, detail="no analysis for this video")
    if analysis_running(video_id):
        raise HTTPException(status_code=409, detail=ANALYSIS_RUNNING_DETAIL)
    pending = [f for f in analysis.findings if needs_check(f)]
    for f in pending:
        f.reviewed = True
    if pending:
        store.write_analysis(video_id, analysis)
        logger.info(
            "marked %d low-confidence finding(s) reviewed on video %s",
            len(pending), video_id,
        )
    return MarkReviewedResponse(marked=len(pending), findings=analysis.findings)


@app.delete("/api/videos/{video_id}/findings/{finding_id}")
def delete_finding(video_id: str, finding_id: str) -> dict[str, bool]:
    get_meta_or_404(video_id)
    manual = store.read_manual(video_id)
    remaining = [f for f in manual if f.id != finding_id]
    if len(remaining) < len(manual):
        store.write_manual(video_id, remaining)
        logger.info("deleted manual finding %s from video %s", finding_id, video_id)
        return {"deleted": True}
    analysis = store.read_analysis(video_id)
    if analysis is not None:
        remaining = [f for f in analysis.findings if f.id != finding_id]
        if len(remaining) < len(analysis.findings):
            if analysis_running(video_id):
                raise HTTPException(status_code=409, detail=ANALYSIS_RUNNING_DETAIL)
            analysis.findings = remaining
            store.write_analysis(video_id, analysis)
            logger.info("deleted model finding %s from video %s", finding_id, video_id)
            return {"deleted": True}
    raise HTTPException(status_code=404, detail="finding not found")


@app.get("/api/videos/{video_id}/report")
def get_report(video_id: str) -> HTMLResponse:
    meta = get_meta_or_404(video_id)
    analysis = store.read_analysis(video_id)
    manual = store.read_manual(video_id)
    if analysis is None and not manual:
        raise HTTPException(status_code=404, detail="no findings to report")
    model = analysis.findings if analysis and analysis.status == "done" else []
    unchecked = sum(1 for f in model if needs_check(f))
    if unchecked:
        plural = "snags haven't" if unchecked > 1 else "snag hasn't"
        raise HTTPException(
            status_code=409,
            detail=f"{unchecked} low-confidence {plural} been checked yet — "
            "review them in the app first.",
        )
    findings = sorted(model + manual, key=lambda f: f.start_s)
    return HTMLResponse(report.build_report(meta, findings))


app.include_router(taught_api.router)

frontend_dist = store.REPO_ROOT / "frontend" / "dist"
if (frontend_dist / "index.html").is_file():
    app.mount("/", StaticFiles(directory=frontend_dist, html=True))
