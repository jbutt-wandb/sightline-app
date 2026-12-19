from typing import Literal

from pydantic import BaseModel

Category = Literal[
    "paint_defect",
    "wall_damage",
    "lighting",
    "fixture_damage",
    "flooring",
    "joinery",
    "plumbing",
    "windows_doors",
    "cleanliness",
    "other",
]
Severity = Literal["low", "medium", "high"]

LOW_CONFIDENCE = 0.6  # review threshold; frontend/src/api.ts mirrors this value


class Finding(BaseModel):
    id: str
    category: Category
    severity: Severity
    title: str
    description: str
    reasoning: str
    start_s: float
    end_s: float
    confidence: float
    location_hint: str
    source: Literal["model", "manual"] = "model"
    edited: bool = False
    verified: bool = False
    reviewed: bool = False


class Progress(BaseModel):
    windows_done: int = 0
    windows_total: int = 0
    current_range: tuple[float, float] | None = None


class Usage(BaseModel):
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    est_cost_usd: float = 0.0


class Analysis(BaseModel):
    status: Literal[
        "pending", "uploading", "analyzing", "merging", "verifying", "done", "error"
    ]
    mode: Literal["direct", "windowed"]
    progress: Progress = Progress()
    findings: list[Finding] = []
    error: str | None = None
    usage: Usage = Usage()


class VideoMeta(BaseModel):
    id: str
    name: str
    duration_s: float
    width: int
    height: int
    ext: str
    openai_file_id: str | None = None
    created_at: str = ""


class SeverityCounts(BaseModel):
    low: int = 0
    medium: int = 0
    high: int = 0


class VideoInfo(BaseModel):
    id: str
    name: str
    duration_s: float
    width: int
    height: int
    analysis_status: str
    uploaded_at: str
    findings_total: int = 0
    severity_counts: SeverityCounts = SeverityCounts()
    windows_done: int = 0
    windows_total: int = 0
