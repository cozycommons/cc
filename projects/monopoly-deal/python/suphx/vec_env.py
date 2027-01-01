"""ctypes wrapper over the batched Rust environment and reader for `MDSX1` datasets."""

from __future__ import annotations

import ctypes
import os
import platform
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, List, Optional, Sequence, Tuple

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from .layout import ACT_DIM, BELIEF_DIM, OBS_DIM, ORACLE_DIM, RULESETS
from .v2_layout import CODE_WIDTH, OBS_DIM_V3

SELF_PLAY = 0
VS_APEX = 1
DEFAULT_MAX_ACTIONS = 128

_u8, _u64, _size, _ptr = ctypes.c_uint8, ctypes.c_uint64, ctypes.c_size_t, ctypes.c_void_p
_f32_p = ctypes.POINTER(ctypes.c_float)
_u8_p = ctypes.POINTER(ctypes.c_uint8)
_i8_p = ctypes.POINTER(ctypes.c_int8)
_u16_p = ctypes.POINTER(ctypes.c_uint16)
_u32_p = ctypes.POINTER(ctypes.c_uint32)
_u64_p = ctypes.POINTER(ctypes.c_uint64)

_SIGNATURES = {
    "md_obs_dim": ([], _size),
    "md_act_dim": ([], _size),
    "md_oracle_dim": ([], _size),
    "md_belief_dim": ([], _size),
    "md_vec_new": ([_size, _u8, _u8, _size, _u64, _u8, _size, ctypes.c_char_p], _ptr),
    "md_vec_free": ([_ptr], None),
    "md_vec_observe": (
        [_ptr, _size, _f32_p, _f32_p, _f32_p, _f32_p, _f32_p, _u32_p, _u8_p, _u16_p], None),
    "md_vec_step": ([_ptr, _u32_p, _f32_p, _u8_p, _i8_p, _u8_p, _u8], None),
    "md_vec_reset_deals": ([_ptr, _u64_p, _u8_p], None),
}

_SIGNATURES_V3 = {
    "md_obs_v3_dim": ([], _size),
    "md_code_dim": ([], _size),
    "md_vec_observe_v3": (
        [_ptr, _size, _f32_p, _f32_p, _f32_p, _f32_p, _f32_p, _u8_p, _u32_p, _u8_p, _u16_p], None),
}


def find_library(path: Optional[str] = None) -> Path:
    name = {"Darwin": "libmonopoly_deal.dylib", "Windows": "monopoly_deal.dll"}.get(
        platform.system(), "libmonopoly_deal.so")
    root = Path(__file__).resolve().parents[2]
    given = path or os.environ.get("MD_LIB")
    lib = Path(given).expanduser() if given else root / "target" / "release" / name
    if not lib.is_file():
        raise FileNotFoundError(f"{lib} not found. Run `cargo build --release` in {root}, or pass --lib.")
    return lib.resolve()


def load_library(path: Optional[str] = None, obs_version: int = 1) -> ctypes.CDLL:
    if obs_version not in (1, 3):
        raise ValueError(f"obs_version must be 1 or 3, got {obs_version}")
    lib = ctypes.CDLL(str(find_library(path)))
    for name, (argtypes, restype) in _SIGNATURES.items():
        try:
            fn = getattr(lib, name)
        except AttributeError:
            raise RuntimeError(f"{lib._name} has no {name}; rebuild library from the current source") from None
        fn.argtypes, fn.restype = argtypes, restype
    got = (lib.md_obs_dim(), lib.md_act_dim(), lib.md_oracle_dim(), lib.md_belief_dim())
    if got != (OBS_DIM, ACT_DIM, ORACLE_DIM, BELIEF_DIM):
        raise RuntimeError(f"library dims (obs, act, oracle, belief) = {got}, expected "
                           f"{(OBS_DIM, ACT_DIM, ORACLE_DIM, BELIEF_DIM)}")
    if obs_version == 3:
        for name, (argtypes, restype) in _SIGNATURES_V3.items():
            try:
                fn = getattr(lib, name)
            except AttributeError:
                raise RuntimeError(f"{lib._name} has no {name}; rebuild library from the current source") from None
            fn.argtypes, fn.restype = argtypes, restype
        got_v3 = (lib.md_obs_v3_dim(), lib.md_code_dim())
        if got_v3 != (OBS_DIM_V3, CODE_WIDTH):
            raise RuntimeError(f"library v3 dims (obs_v3, code) = {got_v3}, expected "
                               f"{(OBS_DIM_V3, CODE_WIDTH)}")
    return lib


class SuphxVecEnv:
    """`n_envs` games stepped together. Public arrays are overwritten by every `observe` and `step`."""

    def __init__(
        self,
        n_envs: int,
        ruleset: str,
        num_players: int,
        opponent_mode: int = SELF_PLAY,
        threads: int = 8,
        seed: int = 1,
        budget: int = 40,
        profile: Optional[str] = None,
        max_actions: int = DEFAULT_MAX_ACTIONS,
        lib_path: Optional[str] = None,
        pin_memory: bool = False,
        obs_version: int = 1,
    ):
        self._handle = None
        if obs_version not in (1, 3):
            raise ValueError(f"obs_version must be 1 or 3, got {obs_version}")
        if profile and not Path(profile).is_file():
            raise FileNotFoundError(profile)
        self._lib = load_library(lib_path, obs_version=obs_version)
        self.n_envs, self.num_players, self.max_actions = n_envs, num_players, max_actions
        self.ruleset = ruleset
        self.obs_version = obs_version
        self.truncated = 0

        def alloc(shape: Tuple[int, ...], pinned: bool = pin_memory) -> np.ndarray:
            if not pinned:
                return np.zeros(shape, np.float32)
            import torch
            return torch.zeros(shape, dtype=torch.float32, pin_memory=True).numpy()

        obs_dim = OBS_DIM_V3 if obs_version == 3 else OBS_DIM
        self.obs = alloc((n_envs, obs_dim))
        self.oracle = alloc((n_envs, ORACLE_DIM))
        self.belief = alloc((n_envs, BELIEF_DIM))
        self.belief_mask = alloc((n_envs, BELIEF_DIM))
        self.act = alloc((n_envs, max_actions, ACT_DIM), pinned=False)
        self.act_counts = np.zeros(n_envs, np.uint32)
        self.players = np.zeros(n_envs, np.uint8)
        self.meta = np.zeros((n_envs, 4), np.uint16)
        self.rewards = np.zeros(n_envs, np.float32)
        self.dones = np.zeros(n_envs, np.uint8)
        self.winners = np.zeros(n_envs, np.int8)
        self.prev_seats = np.zeros(n_envs, np.uint8)
        self._actions = np.zeros(n_envs, np.uint32)
        self._packed = alloc((n_envs * max_actions, ACT_DIM))
        self._row_starts = np.arange(n_envs, dtype=np.int64) * max_actions

        f32_args = [a.ctypes.data_as(_f32_p) for a in (self.obs, self.oracle, self.belief, self.belief_mask, self.act)]
        tail_args = [
            self.act_counts.ctypes.data_as(_u32_p), self.players.ctypes.data_as(_u8_p),
            self.meta.ctypes.data_as(_u16_p),
        ]
        if obs_version == 3:
            self.codes = np.zeros((n_envs, max_actions, CODE_WIDTH), np.uint8)
            self._observe_fn = self._lib.md_vec_observe_v3
            self._observe_args = [max_actions, *f32_args, self.codes.ctypes.data_as(_u8_p), *tail_args]
        else:
            self._observe_fn = self._lib.md_vec_observe
            self._observe_args = [max_actions, *f32_args, *tail_args]
        self._step_args = [
            self._actions.ctypes.data_as(_u32_p), self.rewards.ctypes.data_as(_f32_p),
            self.dones.ctypes.data_as(_u8_p), self.winners.ctypes.data_as(_i8_p),
            self.prev_seats.ctypes.data_as(_u8_p),
        ]
        self._handle = self._lib.md_vec_new(
            n_envs, RULESETS.index(ruleset), num_players, threads, seed, opponent_mode, budget,
            os.fsencode(profile) if profile else None)
        if not self._handle:
            raise RuntimeError("md_vec_new failed (check ruleset, players and profile)")

    def observe(self) -> None:
        self._observe_fn(self._handle, *self._observe_args)
        self.truncated += int((self.act_counts >= self.max_actions).sum())

    def step(self, actions: np.ndarray, auto_reset: bool = True) -> None:
        np.copyto(self._actions, actions, casting="unsafe")
        self._lib.md_vec_step(self._handle, *self._step_args, int(auto_reset))

    def reset_deals(self, seeds: np.ndarray, focal_seats: np.ndarray) -> None:
        seeds = np.ascontiguousarray(seeds, np.uint64)
        focal_seats = np.ascontiguousarray(focal_seats, np.uint8)
        if seeds.shape != (self.n_envs,) or focal_seats.shape != (self.n_envs,):
            raise ValueError(f"need one seed and seat for each of the {self.n_envs} envs")
        self._lib.md_vec_reset_deals(
            self._handle, seeds.ctypes.data_as(_u64_p), focal_seats.ctypes.data_as(_u8_p))

    def packed_actions(self) -> Tuple[np.ndarray, np.ndarray]:
        """Legal action features without padding `[total, ACT_DIM]`, and offsets `[n_envs + 1]`."""
        counts = np.minimum(self.act_counts, self.max_actions).astype(np.int64)
        offsets = np.zeros(self.n_envs + 1, np.int64)
        np.cumsum(counts, out=offsets[1:])
        total = int(offsets[-1])
        rows = np.repeat(self._row_starts - offsets[:-1], counts) + np.arange(total)
        packed = self._packed[:total]
        np.take(self.act.reshape(-1, ACT_DIM), rows, axis=0, out=packed, mode="clip")
        return packed, offsets

    def close(self) -> None:
        if self._handle:
            self._lib.md_vec_free(self._handle)
            self._handle = None

    def __enter__(self) -> "SuphxVecEnv":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()


MAGIC = b"MDSX1"
HEADER = struct.Struct("<5sBBBIIIIQ")
RECORD = struct.Struct("<HHBbBBHH")
EXPLORED = 1
META_COLUMNS = ("seat", "winner", "my_sets", "max_opp_sets", "turn")
_RECORD_WORDS = RECORD.size // 4
_CHUNK = 32_768


@dataclass(frozen=True)
class _Source:
    words: np.ndarray
    starts: np.ndarray
    ruleset: int
    num_players: int


def _scan(path: Path, limit: Optional[int]) -> _Source:
    size = path.stat().st_size
    with open(path, "rb") as handle:
        head = handle.read(HEADER.size)
    if len(head) < HEADER.size or head[:5] != MAGIC:
        raise ValueError(f"{path} is not an MDSX1 file")
    _, version, ruleset, players, obs, oracle, belief, act, count = HEADER.unpack(head)
    if version != 1 or (obs, oracle, belief, act) != (OBS_DIM, ORACLE_DIM, BELIEF_DIM, ACT_DIM):
        raise ValueError(f"{path}: unsupported version {version} or dims {(obs, oracle, belief, act)}")
    if ruleset >= len(RULESETS):
        raise ValueError(f"{path}: unknown ruleset {ruleset}")
    count = min(count, limit) if limit else count

    # Every field is a multiple of 4 bytes, so the whole file can be viewed as float32 words.
    words = np.memmap(path, "<f4", "r", shape=(size // 4,))
    lead = memoryview(words.view("<u2"))
    fixed = _RECORD_WORDS + obs + oracle + 2 * belief
    starts = np.empty(count, np.int64)
    at, end = HEADER.size // 4, len(words)
    for i in range(count):
        if at >= end:
            raise ValueError(f"{path} is truncated: header says {count} samples, found {i}")
        starts[i] = at
        at += fixed + lead[2 * at] * act
    if at > end:
        raise ValueError(f"{path} is truncated in its last sample")
    return _Source(words, starts, ruleset, players)


class SuphxDataset:
    """Decisions from one or more `MDSX1` files, packed into flat arrays.

    `chosen` is always the bot's move. Where `explored` is set, the game went on with a random move
    instead, so its result says nothing about that decision.
    """

    obs: np.ndarray
    oracle: np.ndarray
    belief: np.ndarray
    belief_mask: np.ndarray
    act_feats: np.ndarray
    act_offsets: np.ndarray
    chosen: np.ndarray
    meta: np.ndarray
    explored: np.ndarray
    game: np.ndarray

    def __init__(self, paths: Sequence[Path], max_samples: Optional[int] = None):
        sources: List[_Source] = []
        left = max_samples
        for path in paths:
            if left == 0:
                break
            source = _scan(Path(path), left)
            if len(source.starts):
                sources.append(source)
            left = left - len(source.starts) if left is not None else None
        if not sources:
            raise ValueError("no samples found")
        if len({(s.ruleset, s.num_players) for s in sources}) != 1:
            raise ValueError("all files must share one ruleset and player count")
        self.ruleset = RULESETS[sources[0].ruleset]
        self.num_players = sources[0].num_players

        n = sum(len(s.starts) for s in sources)
        self.act_offsets = np.zeros(n + 1, np.int64)
        self.chosen = np.empty(n, np.int64)
        self.meta = np.empty((n, len(META_COLUMNS)), np.int16)
        self.explored = np.empty(n, bool)
        self.file_starts = np.cumsum([0, *(len(s.starts) for s in sources)])
        counts = np.empty(n, np.int64)
        for source, at in zip(sources, self.file_starts):
            rows = slice(at, at + len(source.starts))
            u16, u8 = source.words.view("<u2"), source.words.view(np.uint8)
            counts[rows] = u16[2 * source.starts]
            self.chosen[rows] = u16[2 * source.starts + 1]
            self.meta[rows, 0] = u8[4 * source.starts + 4]
            self.meta[rows, 1] = u8[4 * source.starts + 5].astype(np.int8)
            self.meta[rows, 2] = u8[4 * source.starts + 6]
            self.meta[rows, 3] = u8[4 * source.starts + 7]
            self.meta[rows, 4] = u16[2 * source.starts + 4]
            self.explored[rows] = (u16[2 * source.starts + 5] & EXPLORED) != 0
        if (self.chosen >= counts).any():
            raise ValueError("a chosen action is outside its legal action list")
        if (self.meta[:, 0] >= self.num_players).any() or (self.meta[:, 1] >= self.num_players).any():
            raise ValueError("a seat or winner is outside the table")
        np.cumsum(counts, out=self.act_offsets[1:])

        self.obs = np.empty((n, OBS_DIM), np.float32)
        self.oracle = np.empty((n, ORACLE_DIM), np.float32)
        self.belief = np.empty((n, BELIEF_DIM), np.float32)
        self.belief_mask = np.empty((n, BELIEF_DIM), np.float32)
        self.act_feats = np.empty((int(self.act_offsets[-1]), ACT_DIM), np.float32)
        for source, at in zip(sources, self.file_starts):
            self._fill(source, int(at), counts)
        self.game = self._infer_games()

    def _fill(self, source: _Source, at: int, counts: np.ndarray) -> None:
        state_dim = OBS_DIM + ORACLE_DIM + 2 * BELIEF_DIM
        states = sliding_window_view(source.words, state_dim)
        actions = sliding_window_view(source.words, ACT_DIM)
        for lo in range(0, len(source.starts), _CHUNK):
            starts = source.starts[lo:lo + _CHUNK] + _RECORD_WORDS
            rows = slice(at + lo, at + lo + len(starts))
            block = states[starts]
            parts = np.split(block, np.cumsum([OBS_DIM, ORACLE_DIM, BELIEF_DIM]), axis=1)
            self.obs[rows], self.oracle[rows], self.belief[rows], self.belief_mask[rows] = parts
            first, last = self.act_offsets[rows.start], self.act_offsets[rows.stop]
            within = np.arange(first, last) - np.repeat(self.act_offsets[rows], counts[rows])
            self.act_feats[first:last] = actions[
                np.repeat(starts + state_dim, counts[rows]) + within * ACT_DIM]

    def _infer_games(self) -> np.ndarray:
        """The format has no game id. Samples of a game are adjacent, so the turn drops when the next starts."""
        starts = np.zeros(len(self), bool)
        starts[1:] = (np.diff(self.meta[:, 4]) < 0) | (np.diff(self.meta[:, 1]) != 0)
        starts[self.file_starts[:-1]] = True
        return np.cumsum(starts) - 1

    def __len__(self) -> int:
        return len(self.chosen)

    @property
    def num_games(self) -> int:
        return int(self.game[-1]) + 1

    @property
    def nbytes(self) -> int:
        return sum(a.nbytes for a in (self.obs, self.oracle, self.belief, self.belief_mask, self.act_feats))

    @property
    def relative_winner(self) -> np.ndarray:
        """Winner counted clockwise from the deciding seat (0 is that seat), or -1 for a draw."""
        return relative_winner(self.meta[:, 1], self.meta[:, 0], self.num_players)

    def split(self, val_fraction: float) -> Tuple[np.ndarray, np.ndarray]:
        """Row indices for training and for the last games of each file."""
        val = np.zeros(len(self), bool)
        for lo, hi in self._files():
            first, last = self.game[lo], self.game[hi - 1]
            held = max(1, round((last - first + 1) * val_fraction))
            val[lo:hi] = self.game[lo:hi] > last - held
        return np.flatnonzero(~val), np.flatnonzero(val)

    def _files(self) -> Iterator[Tuple[int, int]]:
        return zip(self.file_starts[:-1], self.file_starts[1:])


def relative_winner(winner: np.ndarray, seat: np.ndarray, num_players: int) -> np.ndarray:
    winner, seat = winner.astype(np.int64), seat.astype(np.int64)
    return np.where(winner >= 0, (winner - seat) % num_players, -1)
