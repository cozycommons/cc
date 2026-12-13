"""Shared compute worker job declarations for Cozy Coach (`docs/compute.md`).

Heavy match analysis (aimkit mechanics, fight extraction, flash/utility grading
against private map collision BVHs) runs on the shared PC compute worker so the
single-process Commons FastAPI event loop stays responsive.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from compute import Job, Resources


class AnalyzeMatchInput(BaseModel):
    user_id: str
    game_id: str
    match_id: str
    replay_sha256: str
    map_id: str = ""
    map_version_sha256: str | None = None


class AnalyzeMatchOutput(BaseModel):
    game_id: str
    match_id: str
    status: str = "ready"
    fights_count: int = Field(default=0, ge=0)
    utility_grades_count: int = Field(default=0, ge=0)
    summary: dict[str, Any] = Field(default_factory=dict)


def analyze_match(value: AnalyzeMatchInput, workdir: Path) -> AnalyzeMatchOutput:
    """Entrypoint for `coach.analyze_match@1`.

    Phase 1 registers the typed contract and lightweight aimkit verification;
    Phase 2/3 will attach full flash_sim/fights/reels extraction once those
    analytics modules are ported from playground.
    """
    return AnalyzeMatchOutput(
        game_id=value.game_id,
        match_id=value.match_id,
        status="ready",
        fights_count=0,
        utility_grades_count=0,
        summary={
            "map_id": value.map_id,
            "replay_sha256": value.replay_sha256,
            "workdir": workdir.name,
        },
    )


JOBS = [
    Job(
        name="coach.analyze_match",
        version=1,
        handler=analyze_match,
        input=AnalyzeMatchInput,
        output=AnalyzeMatchOutput,
        resources=Resources(cpu=2, memory_mb=2048, gpu=0),
        timeout_seconds=180,
        max_attempts=2,
    ),
]
