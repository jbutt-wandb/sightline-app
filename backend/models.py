from typing import Literal

from pydantic import BaseModel

BUILTIN_CATEGORIES: list[tuple[str, str]] = [
    ("paint_defect", "Paint defect"),
    ("wall_damage", "Wall damage"),
    ("lighting", "Lighting"),
    ("fixture_damage", "Fixture damage"),
    ("flooring", "Flooring"),
    ("joinery", "Joinery"),
    ("plumbing", "Plumbing"),
    ("windows_doors", "Windows & doors"),
    ("cleanliness", "Cleanliness"),
    ("other", "Other"),
]
Severity = Literal["low", "medium", "high"]

LOW_CONFIDENCE = 0.6  # review threshold; frontend/src/api.ts mirrors this value


class Finding(BaseModel):
    id: str
    category: str  # a builtin or taught category slug; kept open so old sidecars outlive deletions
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


class CategoryInfo(BaseModel):
    slug: str
    label: str
    builtin: bool = False


class DetectionSpec(BaseModel):
    """Compiled detection target; the only taught text that reaches analysis prompts."""

    visual_appearance: str
    where_to_look: str
    confusable_with: str


class TaughtSnag(BaseModel):
    id: str
    name: str
    user_text: str
    category_slug: str
    enabled: bool = True
    spec: DetectionSpec
    example_count: int = 0
    created_at: str = ""
    screen_probability: float = 0.0
    compile_usage: Usage = Usage()


class TaughtRegistry(BaseModel):
    """User-taught snag types; `categories` holds user-defined ones only."""

    categories: list[CategoryInfo] = []
    snags: list[TaughtSnag] = []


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
