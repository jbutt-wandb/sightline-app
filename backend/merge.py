"""Deduplicate findings: merge same-category findings whose time ranges overlap,
touch, or sit within MERGE_GAP_S of each other."""

import hashlib
import logging

from models import Finding

logger = logging.getLogger(__name__)

_SEVERITY_RANK = {"low": 0, "medium": 1, "high": 2}

MERGE_GAP_S = 2.0


def finding_id(category: str, title: str, start_s: float, source: str = "model") -> str:
    raw = f"{source}:{category}:{title}:{round(start_s, 1)}"
    return hashlib.sha1(raw.encode()).hexdigest()[:10]


def dedupe_ids(findings: list[Finding]) -> list[Finding]:
    """Guarantee unique ids within a list; a residual collision gets a
    deterministic -2/-3/... suffix based on list order."""
    seen: set[str] = set()
    out: list[Finding] = []
    for f in findings:
        fid, n = f.id, 2
        while fid in seen:
            fid = f"{f.id}-{n}"
            n += 1
        seen.add(fid)
        out.append(f if fid == f.id else f.model_copy(update={"id": fid}))
    return out


def _near(a: Finding, b: Finding) -> bool:
    return max(a.start_s, b.start_s) - min(a.end_s, b.end_s) <= MERGE_GAP_S


def _merge_pair(a: Finding, b: Finding) -> Finding:
    best = a if a.confidence >= b.confidence else b
    start_s = min(a.start_s, b.start_s)
    return Finding(
        id=finding_id(best.category, best.title, start_s),
        category=best.category,
        severity=max(a.severity, b.severity, key=_SEVERITY_RANK.__getitem__),
        title=best.title,
        description=best.description,
        reasoning=best.reasoning,
        start_s=start_s,
        end_s=max(a.end_s, b.end_s),
        confidence=max(a.confidence, b.confidence),
        location_hint=best.location_hint,
    )


def merge_findings(findings: list[Finding]) -> list[Finding]:
    """Merge until fixpoint, then sort by start_s and guarantee unique ids."""
    items = list(findings)
    changed = True
    while changed:
        changed = False
        merged: list[Finding] = []
        for f in items:
            for i, g in enumerate(merged):
                if g.category == f.category and _near(g, f):
                    merged[i] = _merge_pair(g, f)
                    changed = True
                    break
            else:
                merged.append(f)
        items = merged
    logger.info("merged %d raw findings into %d", len(findings), len(items))
    return dedupe_ids(sorted(items, key=lambda f: f.start_s))
