"""Disk-backed video registry under <repo>/data/videos/<id>/."""

import json
import logging
import os
import shutil
import subprocess
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

from models import Analysis, Finding, VideoMeta

logger = logging.getLogger(__name__)

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = REPO_ROOT / "data"
VIDEOS_DIR = DATA_DIR / "videos"

VIDEO_EXTS = {"mp4", "mov", "webm", "mkv"}


def _resolve_tool(name: str) -> str | None:
    """Find an ffmpeg tool on PATH, falling back to the Homebrew install."""
    fallback = Path("/opt/homebrew/bin") / name
    return shutil.which(name) or (str(fallback) if fallback.is_file() else None)


FFPROBE = _resolve_tool("ffprobe")
FFMPEG = _resolve_tool("ffmpeg")


def require_tool(path: str | None, name: str) -> str:
    """Return the resolved tool path, or raise clearly if it was not found."""
    if path is None:
        raise RuntimeError(
            f"{name} not found (checked PATH and /opt/homebrew/bin); install ffmpeg"
        )
    return path


class ProbeError(Exception):
    """Raised when a file is not a readable video."""


def probe(path: Path) -> tuple[float, int, int]:
    """Return (duration_s, width, height); raise ProbeError if not a video."""
    cmd = [
        require_tool(FFPROBE, "ffprobe"), "-v", "error",
        "-show_entries", "format=duration",
        "-show_entries", "stream=codec_type,width,height",
        "-of", "json", str(path),
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired:
        raise ProbeError("ffprobe timed out")
    if result.returncode != 0:
        raise ProbeError(result.stderr.strip() or "ffprobe failed")
    info = json.loads(result.stdout)
    video = next(
        (s for s in info.get("streams", []) if s.get("codec_type") == "video"), None
    )
    if video is None:
        raise ProbeError("no video stream")
    return (
        float(info["format"]["duration"]),
        int(video["width"]),
        int(video["height"]),
    )


def _write_atomic(path: Path, text: str) -> None:
    """Write via a temp file in the same directory + os.replace, so readers
    never see a partially written file."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _dir(video_id: str) -> Path:
    return VIDEOS_DIR / video_id


def video_path(video_id: str) -> Path:
    meta = get_meta(video_id)
    return _dir(video_id) / f"source.{meta.ext}"


def thumb_path(video_id: str) -> Path:
    return _dir(video_id) / "thumb.jpg"


def get_meta(video_id: str) -> VideoMeta:
    return VideoMeta.model_validate_json((_dir(video_id) / "meta.json").read_text())


def save_meta(meta: VideoMeta) -> None:
    _write_atomic(_dir(meta.id) / "meta.json", meta.model_dump_json(indent=2))


def list_videos() -> list[VideoMeta]:
    if not VIDEOS_DIR.is_dir():
        return []
    metas = [get_meta(d.name) for d in VIDEOS_DIR.iterdir() if (d / "meta.json").is_file()]
    return sorted(metas, key=lambda m: m.created_at, reverse=True)


def read_analysis(video_id: str) -> Analysis | None:
    path = _dir(video_id) / "analysis.json"
    if not path.is_file():
        return None
    return Analysis.model_validate_json(path.read_text())


def write_analysis(video_id: str, analysis: Analysis) -> None:
    _write_atomic(_dir(video_id) / "analysis.json", analysis.model_dump_json(indent=2))


def read_manual(video_id: str) -> list[Finding]:
    path = _dir(video_id) / "manual.json"
    if not path.is_file():
        return []
    return [Finding.model_validate(f) for f in json.loads(path.read_text())]


def write_manual(video_id: str, findings: list[Finding]) -> None:
    _write_atomic(
        _dir(video_id) / "manual.json",
        json.dumps([f.model_dump() for f in findings], indent=2),
    )


def generate_thumb(video_id: str, duration_s: float) -> bool:
    """Write thumb.jpg from a frame near the start; returns success."""
    seek = min(1.0, duration_s / 2)
    try:
        result = subprocess.run(
            [
                require_tool(FFMPEG, "ffmpeg"),
                "-ss", f"{seek:.2f}", "-i", str(video_path(video_id)),
                "-frames:v", "1", "-vf", "scale=480:-1", "-q:v", "4",
                str(thumb_path(video_id)), "-y",
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except subprocess.TimeoutExpired:
        logger.warning("thumbnail generation timed out for video %s", video_id)
        return False
    if result.returncode != 0:
        logger.warning(
            "thumbnail generation failed for video %s: %s",
            video_id, (result.stderr or "").strip()[:300],
        )
    return result.returncode == 0


def frame_path(video_id: str, finding_id: str) -> Path:
    path = _dir(video_id) / "frames" / f"{finding_id}.jpg"
    path.parent.mkdir(exist_ok=True)
    return path


def create_video(upload_name: str, src_path: Path) -> VideoMeta:
    """Probe src_path, move it into the data layout, and write meta.json."""
    duration_s, width, height = probe(src_path)
    video_id = uuid.uuid4().hex[:8]
    ext = Path(upload_name).suffix.lstrip(".").lower() or "mp4"
    dest_dir = _dir(video_id)
    dest_dir.mkdir(parents=True)
    try:
        shutil.move(str(src_path), dest_dir / f"source.{ext}")
        meta = VideoMeta(
            id=video_id,
            name=upload_name,
            duration_s=duration_s,
            width=width,
            height=height,
            ext=ext,
            created_at=datetime.now(timezone.utc).isoformat(),
        )
        save_meta(meta)
        generate_thumb(video_id, duration_s)
    except BaseException:
        shutil.rmtree(dest_dir, ignore_errors=True)
        raise
    logger.info(
        "created video %s (%s, %.1fs, %dx%d)",
        video_id, upload_name, duration_s, width, height,
    )
    return meta


def delete_video(video_id: str) -> None:
    """Remove the whole data/videos/<id>/ directory."""
    shutil.rmtree(_dir(video_id))
    logger.info("removed data directory for video %s", video_id)


def migrate_loose_files() -> None:
    """Adopt loose video files sitting in data/ into the registry."""
    VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
    adopted = skipped = 0
    for path in DATA_DIR.iterdir():
        if path.is_file() and path.suffix.lstrip(".").lower() in VIDEO_EXTS:
            try:
                create_video(path.name, path)
                adopted += 1
            except ProbeError as e:
                skipped += 1
                logger.warning("migration: skipped %s (not a video: %s)", path.name, e)
    logger.info("migration: adopted %d loose video file(s), skipped %d", adopted, skipped)
