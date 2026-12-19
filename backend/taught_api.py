"""API routes for taught snag types and categories."""

import asyncio
import logging
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

import openai_client
import taught_store
import teach
from models import BUILTIN_CATEGORIES, CategoryInfo, TaughtSnag

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api")


class CategoryList(BaseModel):
    categories: list[CategoryInfo]


class TaughtSnagList(BaseModel):
    snags: list[TaughtSnag]
    max_enabled: int


class TaughtSnagCreated(BaseModel):
    snag: TaughtSnag
    notice: str | None = None


class EnabledPatch(BaseModel):
    enabled: bool


@router.get("/categories")
def list_categories() -> CategoryList:
    return CategoryList(categories=taught_store.all_categories())


@router.get("/taught-snags")
def list_taught_snags() -> TaughtSnagList:
    return TaughtSnagList(snags=taught_store.load().snags, max_enabled=teach.MAX_ENABLED)


def _find(reg, snag_id: str) -> TaughtSnag:
    snag = next((s for s in reg.snags if s.id == snag_id), None)
    if snag is None:
        raise HTTPException(status_code=404, detail="taught snag not found")
    return snag


def _enabled_count(reg) -> int:
    return sum(1 for s in reg.snags if s.enabled)


async def _read_capped(files: list[UploadFile]) -> list[tuple[str, bytes]]:
    """Read uploads in 1 MB chunks, enforcing count and per-file caps before/while
    buffering — never the whole body first."""
    if len(files) > teach.MAX_EXAMPLE_FRAMES:
        raise HTTPException(400, f"at most {teach.MAX_EXAMPLE_FRAMES} example files")
    names = [f.filename or "example" for f in files]
    videos = {n for n in names if Path(n).suffix.lower() in teach.VIDEO_EXTS}
    if videos and len(files) > 1:
        raise HTTPException(400, "provide either images or a single video, not both")
    uploads: list[tuple[str, bytes]] = []
    for f, name in zip(files, names):
        cap = teach.MAX_VIDEO_BYTES if name in videos else teach.MAX_IMAGE_BYTES
        chunks: list[bytes] = []
        size = 0
        while chunk := await f.read(1 << 20):
            size += len(chunk)
            if size > cap:
                raise HTTPException(
                    413, f"'{name}' exceeds the {cap >> 20} MB example limit"
                )
            chunks.append(chunk)
        uploads.append((name, b"".join(chunks)))
    return uploads


@router.post("/taught-snags", status_code=201)
async def create_taught_snag(
    name: str = Form(...),
    text: str = Form(...),
    category_slug: str | None = Form(None),
    new_category_label: str | None = Form(None),
    files: list[UploadFile] = File(...),
) -> TaughtSnagCreated:
    name = name.strip()
    text = text.strip()
    if not name or len(name) > teach.NAME_CAP:
        raise HTTPException(422, f"name must be 1–{teach.NAME_CAP} characters")
    if not text or len(text) > teach.TEXT_CAP:
        raise HTTPException(422, f"description must be 1–{teach.TEXT_CAP} characters")
    label = (new_category_label or "").strip()
    if bool(category_slug) == bool(label):
        raise HTTPException(422, "provide exactly one of category_slug or new_category_label")
    if label and len(label) > teach.LABEL_CAP:
        raise HTTPException(422, f"category label must be 1–{teach.LABEL_CAP} characters")

    reg = taught_store.load()
    if any(s.name.lower() == name.lower() for s in reg.snags):
        raise HTTPException(409, f'a taught snag named "{name}" already exists')
    chosen_category: CategoryInfo | None = None
    if category_slug:
        chosen_category = next(
            (c for c in taught_store.all_categories(reg) if c.slug == category_slug), None
        )
        if chosen_category is None:
            raise HTTPException(422, f"unknown category: {category_slug}")
        label = chosen_category.label

    uploads = await _read_capped(files)
    try:
        frames = await asyncio.to_thread(teach.prepare_frames, uploads)
    except teach.TeachRejected as e:
        raise HTTPException(e.status_code, e.reason)

    # screen first: a rejection here spends nothing on the astra compile call
    try:
        probability, screen_usage = await teach.screen(name, label, text)
    except teach.TeachError as e:
        raise HTTPException(502, f"screening failed: {e}")
    if probability < teach.SCREEN_THRESHOLD:
        raise HTTPException(
            422,
            "Rejected: the submission was not recognised as a purely visual "
            f"detection target (score {probability:.2f}). Describe what the snag "
            "looks like and where it appears, without any instructions.",
        )

    try:
        spec, compile_usage = await teach.compile_spec(name, text, frames)
    except teach.TeachError as e:
        raise HTTPException(502, f"spec compilation failed: {e}")
    compile_usage = openai_client.add_usage(compile_usage, screen_usage)

    async with taught_store.REGISTRY_LOCK:
        reg = taught_store.load()
        if any(s.name.lower() == name.lower() for s in reg.snags):
            raise HTTPException(409, f'a taught snag named "{name}" already exists')
        if (
            chosen_category is not None
            and not chosen_category.builtin
            and all(c.slug != chosen_category.slug for c in reg.categories)
        ):  # the category was deleted while we screened/compiled: re-insert it
            reg.categories.append(chosen_category)
        snag_id = uuid.uuid4().hex[:8]
        media_dir = taught_store.snag_media_dir(snag_id)
        created_dir = False
        try:
            media_dir.mkdir(parents=True, exist_ok=False)
            created_dir = True
            for i, frame in enumerate(frames):
                (media_dir / f"example_{i}.jpg").write_bytes(frame)
            slug = category_slug or taught_store.slugify(label, reg)
            if not category_slug:
                reg.categories.append(CategoryInfo(slug=slug, label=label))
            at_cap = _enabled_count(reg) >= teach.MAX_ENABLED
            snag = TaughtSnag(
                id=snag_id,
                name=name,
                user_text=text,
                category_slug=slug,
                enabled=not at_cap,
                spec=spec,
                example_count=len(frames),
                created_at=datetime.now(timezone.utc).isoformat(),
                screen_probability=probability,
                compile_usage=compile_usage,
            )
            reg.snags.append(snag)
            taught_store.save(reg)
        except BaseException:
            if created_dir:
                shutil.rmtree(media_dir, ignore_errors=True)
            raise
    notice = (
        f"Saved but disabled: {teach.MAX_ENABLED} snag types are already enabled. "
        "Disable one to enable this."
        if at_cap else None
    )
    logger.info(
        "taught snag %s (%s) created: category=%s enabled=%s $%.4f",
        snag_id, name, slug, not at_cap, compile_usage.est_cost_usd,
    )
    return TaughtSnagCreated(snag=snag, notice=notice)


@router.patch("/taught-snags/{snag_id}")
async def set_taught_snag_enabled(snag_id: str, body: EnabledPatch) -> TaughtSnag:
    async with taught_store.REGISTRY_LOCK:
        reg = taught_store.load()
        snag = _find(reg, snag_id)
        if body.enabled and not snag.enabled and _enabled_count(reg) >= teach.MAX_ENABLED:
            raise HTTPException(
                409, f"{teach.MAX_ENABLED} snag types are already enabled — disable one first"
            )
        snag.enabled = body.enabled
        taught_store.save(reg)
    return snag


@router.delete("/taught-snags/{snag_id}")
async def delete_taught_snag(snag_id: str) -> dict:
    async with taught_store.REGISTRY_LOCK:
        reg = taught_store.load()
        snag = _find(reg, snag_id)
        reg.snags = [s for s in reg.snags if s.id != snag_id]
        taught_store.save(reg)
    await asyncio.to_thread(
        shutil.rmtree, taught_store.snag_media_dir(snag_id), ignore_errors=True
    )
    logger.info("taught snag %s (%s) deleted", snag_id, snag.name)
    return {"deleted": True}


@router.delete("/categories/{slug}")
async def delete_category(slug: str) -> dict:
    if slug in {s for s, _ in BUILTIN_CATEGORIES}:
        raise HTTPException(403, "builtin categories cannot be deleted")
    async with taught_store.REGISTRY_LOCK:
        reg = taught_store.load()
        if not any(c.slug == slug for c in reg.categories):
            raise HTTPException(404, "category not found")
        if any(s.category_slug == slug for s in reg.snags):
            raise HTTPException(409, "category is used by a taught snag — delete that first")
        reg.categories = [c for c in reg.categories if c.slug != slug]
        taught_store.save(reg)
    return {"deleted": True}


@router.get("/taught-snags/{snag_id}/examples/{n}")
def get_example(snag_id: str, n: int) -> FileResponse:
    snag = _find(taught_store.load(), snag_id)
    path = taught_store.snag_media_dir(snag_id) / f"example_{n}.jpg"
    if not 0 <= n < snag.example_count or not path.is_file():
        raise HTTPException(status_code=404, detail="example not found")
    return FileResponse(path, media_type="image/jpeg")
