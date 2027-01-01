"""Byte layouts and slot positions of the v2/v3 formats, `MDSX2`/`MDSX3` datasets and `MDSW2`/`MDSW3` weights."""

from __future__ import annotations

import struct

import numpy as np

SHARD_MAGIC = b"MDSX2"
SHARD_MAGIC_V3 = b"MDSX3"
SHARD_HEADER = struct.Struct("<5sBBBIIIIQ")
WEIGHTS_MAGIC = b"MDSW2"
WEIGHTS_MAGIC_V3 = b"MDSW3"
VERSION = 2
VERSION_V3 = 3

OBS_DIM_V2 = 256
OBS_DIM_V3 = 304

RECORD = np.dtype([
    ("game_id", "<u4"), ("num_actions", "<u2"), ("chosen", "<u2"), ("seat", "u1"), ("winner", "i1"),
    ("my_sets", "u1"), ("max_opp_sets", "u1"), ("turn", "<u2"), ("flags", "<u2"), ("belief", "<u8"),
    ("belief_mask", "<u8"), ("root_value", "<f4", (4,)),
])
SEARCH = np.dtype([("q", "<f4"), ("se", "<f4"), ("worlds", "<u2"), ("twin", "<u2")])

EXPLORED = 1
SEARCHED = 2
TIGHT_RACE = 4

MAX_PLAYERS = 4
V1_OBS_USED = 226
OPPONENT_AT = 94
OPPONENT_WIDTH = 28

NUM_COLOR_CODES = 11
NUM_CARD_BUCKETS = 32
NUM_FLAG_BITS = 8
CODE_WIDTH = 5
CODE_LIMITS = (256, NUM_COLOR_CODES, NUM_COLOR_CODES, NUM_CARD_BUCKETS, 256)
