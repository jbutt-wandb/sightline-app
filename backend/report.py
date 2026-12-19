"""Self-contained printable HTML snag report."""

import base64
import html
import logging
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date

import store
import taught_store
from models import Finding, VideoMeta

logger = logging.getLogger(__name__)

FRAME_WORKERS = 4

_SEVERITY_COLORS = {"low": "#2e7d32", "medium": "#b36b00", "high": "#b3261e"}

_CSS = """
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
         color: #1f2430; background: #fff; max-width: 860px; margin: 0 auto;
         padding: 32px 24px; line-height: 1.45; }
  h1 { margin: 0 0 4px; font-size: 28px; }
  h2 { font-size: 18px; border-bottom: 2px solid #e4e7ee; padding-bottom: 6px; margin-top: 36px; }
  .muted { color: #5b6372; font-size: 14px; }
  .counts span { margin-right: 14px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 14px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #e4e7ee; }
  th { background: #f4f6fa; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  .badge { display: inline-block; color: #fff; border-radius: 4px; padding: 1px 8px;
           font-size: 12px; font-weight: 600; text-transform: uppercase; }
  .tag { display: inline-block; background: #eef1f6; color: #3c4454; border-radius: 4px;
         padding: 1px 8px; font-size: 12px; font-weight: 600; }
  .card { border: 1px solid #dde1e9; border-radius: 8px; padding: 16px 18px; margin: 16px 0;
          page-break-inside: avoid; break-inside: avoid; }
  .card h3 { margin: 0 0 6px; font-size: 16px; }
  .card .meta { font-size: 13px; color: #5b6372; margin-bottom: 10px; }
  .card img { display: block; max-width: 100%; border-radius: 6px; margin: 10px 0; }
  .card p { margin: 6px 0; font-size: 14px; }
  .label { font-weight: 600; }
  td a { color: inherit; }
  .signoff { display: inline-block; width: 56px; height: 24px; border: 1px solid #9aa1ad;
             border-radius: 3px; vertical-align: middle; }
  @media print { body { padding: 0; } .card { page-break-inside: avoid; } }
"""


def _ts(seconds: float) -> str:
    return f"{int(seconds) // 60}:{int(seconds) % 60:02d}"


def _humanize(category: str, labels: dict[str, str]) -> str:
    return labels.get(category) or category.replace("_", " ").capitalize()


def _badge(severity: str) -> str:
    return f'<span class="badge" style="background:{_SEVERITY_COLORS[severity]}">{severity}</span>'


def _extract_frame(video_path: str, finding: Finding, path) -> None:
    t = (finding.start_s + finding.end_s) / 2
    try:
        subprocess.run(
            [
                store.require_tool(store.FFMPEG, "ffmpeg"),
                "-ss", f"{t:.2f}", "-i", video_path,
                "-frames:v", "1", "-vf", "scale=560:-2", "-q:v", "5", str(path), "-y",
            ],
            capture_output=True,
            timeout=30,
        )
    except subprocess.TimeoutExpired:
        logger.warning("report frame extraction timed out for finding %s", finding.id)


def warm_frames(video_id: str, findings: list[Finding]) -> None:
    """Extract any missing cached frames, up to FRAME_WORKERS ffmpeg at a time."""
    missing = [f for f in findings if not store.frame_path(video_id, f.id).is_file()]
    if not missing:
        return
    video = str(store.video_path(video_id))
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=FRAME_WORKERS) as pool:
        for f in missing:
            pool.submit(_extract_frame, video, f, store.frame_path(video_id, f.id))
    logger.info(
        "extracted %d report frame(s) for video %s in %.1fs",
        len(missing), video_id, time.monotonic() - started,
    )


def _frame_data_uri(video_id: str, finding: Finding) -> str | None:
    """Base64 data URI of the finding's cached frame (see warm_frames), if any."""
    path = store.frame_path(video_id, finding.id)
    if not path.is_file():
        return None
    return "data:image/jpeg;base64," + base64.b64encode(path.read_bytes()).decode()


def _summary_row(i: int, f: Finding, labels: dict[str, str]) -> str:
    return (
        f"<tr><td>{i}</td><td>{_ts(f.start_s)}</td>"
        f'<td><a href="#{f.id}">{html.escape(f.title)}</a></td>'
        f"<td>{html.escape(_humanize(f.category, labels))}</td><td>{_badge(f.severity)}</td>"
        f'<td>{html.escape(f.location_hint)}</td><td><span class="signoff"></span></td></tr>'
    )


def _card(video_id: str, i: int, f: Finding, labels: dict[str, str]) -> str:
    manual = f.source == "manual"
    img_uri = _frame_data_uri(video_id, f)
    img = f'<img src="{img_uri}" alt="frame at {_ts(f.start_s)}">' if img_uri else ""
    note_label = "Inspector note" if manual else "Reasoning"
    note = (
        f'<p><span class="label">{note_label}:</span> {html.escape(f.reasoning)}</p>'
        if f.reasoning else ""
    )
    source_tag = "Manually added" if manual else "AI detected"
    if f.edited:
        source_tag += " &middot; edited"
    return f"""
  <div class="card" id="{f.id}">
    <h3>{i}. {html.escape(f.title)} {_badge(f.severity)} <span class="tag">{source_tag}</span></h3>
    <div class="meta">{html.escape(_humanize(f.category, labels))} &middot;
      {_ts(f.start_s)}&ndash;{_ts(f.end_s)} &middot; {html.escape(f.location_hint)}</div>
    {img}
    <p>{html.escape(f.description)}</p>
    {note}
  </div>"""


def build_report(meta: VideoMeta, findings: list[Finding]) -> str:
    started = time.monotonic()
    warm_frames(meta.id, findings)
    generated = date.today().isoformat()
    counts = " ".join(
        f'<span style="color:{_SEVERITY_COLORS[sev]}">{sev}: {n}</span>'
        for sev in ("high", "medium", "low")
        if (n := sum(1 for f in findings if f.severity == sev))
    )
    labels = taught_store.category_labels()
    rows = "\n".join(_summary_row(i, f, labels) for i, f in enumerate(findings, 1))
    cards = "\n".join(_card(meta.id, i, f, labels) for i, f in enumerate(findings, 1))
    html_doc = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sightline report — {html.escape(meta.name)}</title>
<style>{_CSS}</style>
</head>
<body>
  <h1>Snag Report — {html.escape(meta.name)}</h1>
  <p class="muted">Generated {generated}
    &middot; duration {_ts(meta.duration_s)} &middot; {len(findings)} finding(s)</p>
  <p class="counts">{counts}</p>

  <h2>Summary</h2>
  <table>
    <tr><th>#</th><th>Time</th><th>Title</th><th>Category</th><th>Severity</th><th>Location</th><th>Resolved</th></tr>
    {rows}
  </table>

  <h2>Findings</h2>
  {cards}
</body>
</html>
"""
    logger.info(
        "built report for video %s: %d finding(s), %d bytes, %.2fs",
        meta.id, len(findings), len(html_doc.encode()), time.monotonic() - started,
    )
    return html_doc
