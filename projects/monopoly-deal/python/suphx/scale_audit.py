"""Dense matrix work and serialized size of the inference layers only."""

from __future__ import annotations

from math import prod

from . import export_weights, v2_export
from .v2_layout import OBS_DIM_V3
from .v2_model import ModelConfigV2


def inference_cost(hidden: int, blocks: int, players: int = 2) -> dict[str, int]:
    config = ModelConfigV2(players, hidden, blocks, obs_dim=OBS_DIM_V3)
    shapes = v2_export._shapes(config)
    size = v2_export._HEADER.size
    state = action = value = 0
    for kind, name in export_weights.layers(config):
        shape = shapes[name + ".weight"]
        size += 8 * shape[0]
        if kind == export_weights.NORM:
            continue
        macs = prod(shape)
        size += macs
        if name.startswith(("act_proj.", "scorer.")):
            action += macs
        else:
            state += macs
            if name.startswith(("trunk.", "value_head.")):
                value += macs
    for name, shape in v2_export.fusion_tensors(config.act_hidden):
        size += 4 * prod(shape)
        if name.endswith("_proj.weight"):
            action += prod(shape)
    return {"int8_bytes": size, "value_macs": value, "state_macs": state, "per_distinct_action_macs": action}
