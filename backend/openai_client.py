"""Async wrapper around OpenAI video understanding (gpt-6.3-astra + video_read)."""

import logging
import os
import time
from pathlib import Path

from openai import AsyncOpenAI, BadRequestError
from pydantic import BaseModel, ValidationError

from models import Severity, Usage

logger = logging.getLogger(__name__)

MODEL = "gpt-6.3-astra"
BIG_INPUT_THRESHOLD = 272_000  # tokens; above this a request bills at the higher rate
PRICES = {False: (8.0, 40.0), True: (16.0, 60.0)}  # $/1M (input, output), keyed by "big"
CACHED_INPUT_DISCOUNT = 0.10  # cached input tokens bill at 10% of the input rate
VALID_EFFORTS = ("low", "medium", "high")

_client: AsyncOpenAI | None = None
_use_schema = True  # flips off for the session if the API rejects json_schema + video_read


def client() -> AsyncOpenAI:
    global _client
    if _client is None:
        _client = AsyncOpenAI()
    return _client


class AnalyzeError(Exception):
    """analyze() failed; `usage` holds tokens already consumed by its attempts."""

    def __init__(self, cause: Exception, usage: Usage) -> None:
        super().__init__(f"{type(cause).__name__}: {cause}")
        self.usage = usage


class FindingDraft(BaseModel):
    """models.Finding minus the server-computed id."""

    category: str  # constrained per request via the schema enum (see _strict_schema)
    severity: Severity
    title: str
    description: str
    reasoning: str
    start_s: float
    end_s: float
    confidence: float
    location_hint: str


class FindingsPayload(BaseModel):
    findings: list[FindingDraft]


def _close_schema(node: object) -> None:  # strict mode needs additionalProperties: false
    if isinstance(node, dict):
        if node.get("type") == "object":
            node["additionalProperties"] = False
        for value in node.values():
            _close_schema(value)
    elif isinstance(node, list):
        for value in node:
            _close_schema(value)


def _strict_schema(categories: list[str]) -> dict:
    schema = FindingsPayload.model_json_schema()
    schema["$defs"]["FindingDraft"]["properties"]["category"] = {
        "type": "string",
        "enum": categories,
    }
    _close_schema(schema)
    return schema


async def upload_video(path: Path) -> str:
    size = path.stat().st_size
    started = time.monotonic()
    with open(path, "rb") as f:
        file = await client().files.create(file=f, purpose="user_data")
    logger.info(
        "uploaded %s to OpenAI (%.1f MB in %.1fs) -> %s",
        path.name, size / 1e6, time.monotonic() - started, file.id,
    )
    return file.id


def reasoning_effort() -> str:
    """SIGHTLINE_REASONING_EFFORT env var, validated; defaults to medium."""
    effort = os.environ.get("SIGHTLINE_REASONING_EFFORT", "medium").strip().lower()
    if effort not in VALID_EFFORTS:
        logger.warning(
            "SIGHTLINE_REASONING_EFFORT=%r is not one of %s; using medium",
            effort, "/".join(VALID_EFFORTS),
        )
        return "medium"
    return effort


def _request_kwargs(
    file_id: str, text: str, use_schema: bool, instructions: str, categories: list[str]
) -> dict:
    kwargs: dict = {
        "model": MODEL,
        "instructions": instructions,
        "reasoning": {"effort": reasoning_effort()},
        "tools": [{"type": "video_read", "execution": "server"}],
        "input": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "input_video_reference",
                        "execution": "server",
                        "file_id": file_id,
                    },
                    {"type": "input_text", "text": text},
                ],
            }
        ],
    }
    if use_schema:
        kwargs["text"] = {
            "format": {
                "type": "json_schema",
                "name": "snagging_findings",
                "strict": True,
                "schema": _strict_schema(categories),
            }
        }
    return kwargs


def _field(obj, name: str, default=None):
    """Attribute or dict key, whichever the SDK object exposes."""
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _cached_tokens(u) -> int:
    details = _field(u, "input_tokens_details") or _field(u, "prompt_tokens_details")
    try:
        return int(_field(details, "cached_tokens", 0) or 0) if details else 0
    except (TypeError, ValueError):
        return 0


def _usage(resp) -> Usage:
    u = resp.usage
    cached = min(_cached_tokens(u), u.input_tokens)
    price_in, price_out = PRICES[u.input_tokens > BIG_INPUT_THRESHOLD]
    billable_input = (u.input_tokens - cached) + cached * CACHED_INPUT_DISCOUNT
    return Usage(
        input_tokens=u.input_tokens,
        output_tokens=u.output_tokens,
        cached_tokens=cached,
        est_cost_usd=billable_input / 1e6 * price_in + u.output_tokens / 1e6 * price_out,
    )


def add_usage(a: Usage, b: Usage) -> Usage:
    return Usage(
        input_tokens=a.input_tokens + b.input_tokens,
        output_tokens=a.output_tokens + b.output_tokens,
        cached_tokens=a.cached_tokens + b.cached_tokens,
        est_cost_usd=a.est_cost_usd + b.est_cost_usd,
    )


def _parse(text: str) -> FindingsPayload:
    text = text.strip()
    start, end = text.find("{"), text.rfind("}")  # strips fences/prose if any
    if start == -1 or end <= start:
        raise ValueError(f"no JSON object in output: {text[:200]!r}")
    return FindingsPayload.model_validate_json(text[start : end + 1])


async def analyze(
    file_id: str,
    text: str,
    label: str = "direct",
    *,
    instructions: str,
    categories: list[str],
) -> tuple[list[FindingDraft], Usage]:
    """One video-understanding request; retries once on invalid output.

    Returns validated findings plus usage accumulated over all attempts.
    On failure raises AnalyzeError carrying the usage consumed so far.
    `label` names the request (e.g. the window range) in log lines.
    """
    global _use_schema
    total = Usage()
    last_err: Exception = ValueError("no attempts made")
    logger.debug("request [%s]: file_id=%s, prompt=%r", label, file_id, text)
    for attempt in range(2):
        started = time.monotonic()
        try:
            try:
                resp = await client().responses.create(
                    **_request_kwargs(file_id, text, _use_schema, instructions, categories)
                )
            except BadRequestError:
                if not _use_schema:
                    raise
                _use_schema = False  # json_schema + video_read rejected: plain-JSON fallback
                logger.warning(
                    "request [%s]: json_schema rejected, falling back to plain JSON", label
                )
                resp = await client().responses.create(
                    **_request_kwargs(file_id, text, False, instructions, categories)
                )
        except Exception as e:
            logger.error("request [%s] failed: %s", label, e)
            raise AnalyzeError(e, total) from e
        usage = _usage(resp)
        total = add_usage(total, usage)
        logger.info(
            "request [%s]: %.1fs, %d in (%d cached) / %d out tokens, $%.4f",
            label, time.monotonic() - started,
            usage.input_tokens, usage.cached_tokens, usage.output_tokens,
            usage.est_cost_usd,
        )
        logger.debug("request [%s] output: %r", label, resp.output_text)
        try:
            drafts = _parse(resp.output_text).findings
            known = set(categories)
            for d in drafts:  # plain-JSON fallback enforces no enum
                if d.category not in known:
                    logger.warning(
                        "request [%s]: unknown category %r coerced to 'other'",
                        label, d.category,
                    )
                    d.category = "other"
            return drafts, total
        except (ValidationError, ValueError) as e:
            last_err = e
            if attempt == 0:
                logger.warning("request [%s]: invalid output, retrying: %s", label, e)
    logger.error("request [%s] failed after retry: %s", label, last_err)
    raise AnalyzeError(last_err, total) from last_err
