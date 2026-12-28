"""Fast ctypes bridge to the Rust libmonopoly_deal C-ABI engine."""

from __future__ import annotations

import ctypes
import platform
from pathlib import Path
from typing import Tuple

import numpy as np


def _find_library() -> Path:
    root = Path(__file__).resolve().parent.parent
    sys_name = platform.system()
    if sys_name == "Darwin":
        lib_name = "libmonopoly_deal.dylib"
    elif sys_name == "Windows":
        lib_name = "monopoly_deal.dll"
    else:
        lib_name = "libmonopoly_deal.so"

    for sub in ("target/release", "target/debug"):
        candidate = root / sub / lib_name
        if candidate.exists():
            return candidate
    raise FileNotFoundError(
        f"Could not find {lib_name} under {root / 'target'}. Run `cargo build --release` first."
    )


class MonopolyDealLib:
    def __init__(self, lib_path: Path | None = None):
        path = lib_path or _find_library()
        self.lib = ctypes.CDLL(str(path))
        self.lib.md_obs_dim.restype = ctypes.c_size_t
        self.lib.md_act_dim.restype = ctypes.c_size_t

        self.lib.md_env_new.argtypes = [ctypes.c_uint8, ctypes.c_uint8, ctypes.c_uint64]
        self.lib.md_env_new.restype = ctypes.c_void_p

        self.lib.md_env_free.argtypes = [ctypes.c_void_p]
        self.lib.md_env_free.restype = None

        self.lib.md_env_reset.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint8,
            ctypes.c_uint8,
            ctypes.c_uint64,
        ]
        self.lib.md_env_reset.restype = None

        self.lib.md_env_is_done.argtypes = [ctypes.c_void_p]
        self.lib.md_env_is_done.restype = ctypes.c_uint8

        self.lib.md_env_winner.argtypes = [ctypes.c_void_p]
        self.lib.md_env_winner.restype = ctypes.c_int32

        self.lib.md_env_decision_player.argtypes = [ctypes.c_void_p]
        self.lib.md_env_decision_player.restype = ctypes.c_uint8

        self.lib.md_env_num_legal.argtypes = [ctypes.c_void_p]
        self.lib.md_env_num_legal.restype = ctypes.c_size_t

        self.lib.md_env_observe.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_float),
            ctypes.POINTER(ctypes.c_float),
            ctypes.c_size_t,
        ]
        self.lib.md_env_observe.restype = ctypes.c_size_t

        self.lib.md_env_step.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
        self.lib.md_env_step.restype = ctypes.c_uint8

        self.lib.md_env_heuristic_value.argtypes = [ctypes.c_void_p, ctypes.c_uint8]
        self.lib.md_env_heuristic_value.restype = ctypes.c_float

        self.lib.md_env_turn.argtypes = [ctypes.c_void_p]
        self.lib.md_env_turn.restype = ctypes.c_uint32

        self.obs_dim = int(self.lib.md_obs_dim())
        self.act_dim = int(self.lib.md_act_dim())


class MonopolyDealEnv:
    MAX_ACTIONS = 96

    def __init__(self, lib: MonopolyDealLib, ruleset: str = "no_mercy", num_players: int = 2, seed: int = 1):
        self.api = lib
        self.ruleset_id = 0 if ruleset == "classic" else 1
        self.num_players = num_players
        self.ptr = lib.lib.md_env_new(self.ruleset_id, num_players, seed)
        self._obs_buf = np.zeros(lib.obs_dim, dtype=np.float32)
        self._act_buf = np.zeros((self.MAX_ACTIONS, lib.act_dim), dtype=np.float32)

    def close(self) -> None:
        if self.ptr:
            self.api.lib.md_env_free(self.ptr)
            self.ptr = None

    def __del__(self) -> None:
        self.close()

    def reset(self, seed: int, ruleset_id: int | None = None, num_players: int | None = None) -> None:
        if ruleset_id is not None:
            self.ruleset_id = ruleset_id
        if num_players is not None:
            self.num_players = num_players
        self.api.lib.md_env_reset(self.ptr, self.ruleset_id, self.num_players, seed)

    @property
    def is_done(self) -> bool:
        return bool(self.api.lib.md_env_is_done(self.ptr))

    @property
    def winner(self) -> int:
        return int(self.api.lib.md_env_winner(self.ptr))

    @property
    def decision_player(self) -> int:
        return int(self.api.lib.md_env_decision_player(self.ptr))

    @property
    def turn(self) -> int:
        return int(self.api.lib.md_env_turn(self.ptr))

    def heuristic_value(self, player: int) -> float:
        return float(self.api.lib.md_env_heuristic_value(self.ptr, player))

    def observe(self) -> Tuple[np.ndarray, np.ndarray]:
        n = int(
            self.api.lib.md_env_observe(
                self.ptr,
                self._obs_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                self._act_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                self.MAX_ACTIONS,
            )
        )
        return self._obs_buf.copy(), self._act_buf[:n].copy()

    def step(self, action_idx: int) -> bool:
        return bool(self.api.lib.md_env_step(self.ptr, action_idx))
