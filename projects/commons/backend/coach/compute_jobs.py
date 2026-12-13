"""Shared compute worker job declarations for Cozy Coach (`docs/compute.md`).

Heavy match analysis (aimkit mechanics, fight extraction, flash/utility grading
against private map collision BVHs) runs on the shared PC compute worker so the
single-process Commons FastAPI event loop stays responsive.
"""
from __future__ import annotations

import gzip
import json
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from compute import Job, Resources

from . import flash_sim, study


class AnalyzeMatchInput(BaseModel):
    user_id: str
    game_id: str
    match_id: str
    replay_sha256: str
    map_id: str = ""
    map_version_sha256: str | None = None
    focus_handle: str = ""
    replay_path: str | None = None
    collision_path: str | None = None


class AnalyzeMatchOutput(BaseModel):
    game_id: str
    match_id: str
    status: str = "ready"
    fights_count: int = Field(default=0, ge=0)
    utility_grades_count: int = Field(default=0, ge=0)
    summary: dict[str, Any] = Field(default_factory=dict)


def analyze_match(value: AnalyzeMatchInput, workdir: Path) -> AnalyzeMatchOutput:
    """Entrypoint for `coach.analyze_match@1` on the shared PC compute worker."""
    if value.replay_path:
        raw_path = Path(value.replay_path)
        raw = gzip.decompress(raw_path.read_bytes()) if raw_path.name.endswith(".gz") else raw_path.read_bytes()
        doc = json.loads(raw.decode("utf-8"))
        mesh = flash_sim.CollisionMesh.load(Path(value.collision_path)) if value.collision_path else None
        try:
            analyzed = study.analyze_replay_document(doc, focus_handle=value.focus_handle, mesh=mesh)
        finally:
            if mesh is not None:
                mesh.close()
        return AnalyzeMatchOutput(
            game_id=value.game_id,
            match_id=value.match_id,
            status="ready",
            fights_count=len(analyzed["fights"]),
            utility_grades_count=len(analyzed["utility_grades"]),
            summary=analyzed["summary"],
        )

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
