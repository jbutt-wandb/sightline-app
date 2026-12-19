"""Registry of user-taught snag types and their custom categories."""

import asyncio
import logging
import re
import time
from pathlib import Path

from pydantic import ValidationError

import store
from models import BUILTIN_CATEGORIES, CategoryInfo, TaughtRegistry, TaughtSnag

logger = logging.getLogger(__name__)

TAUGHT_DIR = store.DATA_DIR / "taught_snags"
_REGISTRY = TAUGHT_DIR / "registry.json"
_SLUG_RE = re.compile(r"^[a-z0-9_]{1,40}$")

REGISTRY_LOCK = asyncio.Lock()  # serialises API read-modify-write cycles


def init() -> None:
    TAUGHT_DIR.mkdir(parents=True, exist_ok=True)


def load() -> TaughtRegistry:
    """Current registry; a corrupt file is quarantined so analysis never crashes on it."""
    if not _REGISTRY.is_file():
        return TaughtRegistry()
    try:
        return TaughtRegistry.model_validate_json(_REGISTRY.read_text())
    except (ValidationError, ValueError) as e:
        quarantine = _REGISTRY.with_name(f"registry.json.corrupt-{int(time.time())}")
        try:
            _REGISTRY.rename(quarantine)
        except OSError:  # a concurrent loader already quarantined it
            pass
        logger.error(
            "taught-snag registry corrupt, quarantined to %s: %s", quarantine.name, e
        )
        return TaughtRegistry()


def save(reg: TaughtRegistry) -> None:
    store._write_atomic(_REGISTRY, reg.model_dump_json(indent=2))


def builtin_infos() -> list[CategoryInfo]:
    return [CategoryInfo(slug=s, label=l, builtin=True) for s, l in BUILTIN_CATEGORIES]


def all_categories(reg: TaughtRegistry | None = None) -> list[CategoryInfo]:
    reg = reg if reg is not None else load()
    return builtin_infos() + reg.categories


def category_slugs(reg: TaughtRegistry | None = None) -> list[str]:
    return [c.slug for c in all_categories(reg)]


def category_labels(reg: TaughtRegistry | None = None) -> dict[str, str]:
    return {c.slug: c.label for c in all_categories(reg)}


def enabled_snags(reg: TaughtRegistry | None = None) -> list[TaughtSnag]:
    reg = reg if reg is not None else load()
    return [s for s in reg.snags if s.enabled]


def snag_media_dir(snag_id: str) -> Path:
    return TAUGHT_DIR / snag_id


def slugify(label: str, reg: TaughtRegistry | None = None) -> str:
    """Slug for a new category label, unique among existing slugs."""
    base = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:40] or "category"
    if not _SLUG_RE.match(base):
        base = "category"
    existing = set(category_slugs(reg))
    slug, n = base, 2
    while slug in existing:
        suffix = f"_{n}"
        slug = base[: 40 - len(suffix)] + suffix
        n += 1
    return slug
