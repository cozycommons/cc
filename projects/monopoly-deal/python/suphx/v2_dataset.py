"""Streams `MDSX2`/`MDSX3` shards: a small index stays in memory and records are read in shuffled buffers."""

from __future__ import annotations

import ctypes
import functools
import hashlib
import os
import shutil
import sys
import threading
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any, Callable, Iterator, List, NamedTuple, Optional, Sequence, Tuple

import numpy as np
import torch
from numpy.lib.stride_tricks import sliding_window_view
from torch import Tensor

from . import v2_layout as v2
from .layout import ACT_DIM, BELIEF_DIM, OBS_DIM, RULESETS
from .vec_env import relative_winner

_ACT_BYTES = 2 * ACT_DIM
_PER_ACTION = _ACT_BYTES + v2.CODE_WIDTH + v2.SEARCH.itemsize + 2
_SCAN_BYTES = 16 << 20
_PARSE_BYTES = 32 << 20
_STAGING_BYTES = 64 << 20
_BLOCK_ROWS = 512
# Mean Q is the first choice's win chance plus a paired gain. The gain may come from a later round, so the sum can
# reach -1 or 2. The margin forgives rounding in the exporter.
_Q_RANGE = (-1.05, 2.05)


def record_bytes(num_actions: Any, obs_dim: int = OBS_DIM) -> Any:
    return v2.RECORD.itemsize + 2 * obs_dim + num_actions * _PER_ACTION


def _windows(raw: np.ndarray, at: np.ndarray, width: int, dtype: Any) -> np.ndarray:
    """Copies `width` bytes from each offset and views them as `dtype`. Offsets need no alignment."""
    return sliding_window_view(raw, width)[at].reshape(len(at), width).view(dtype)


@dataclass(frozen=True)
class _Shard:
    """`name` is the file the user passed. `path` may be its unpacked copy in the cache."""

    name: str
    path: Path
    ruleset: int
    num_players: int
    obs_dim: int
    count: int
    wanted: int


def plain_shard(path: Path, cache: Path) -> Path:
    """Unpacks a `.zst` shard into `cache` once, because shuffled reads need random access."""
    if path.suffix != ".zst":
        return path
    try:
        import zstandard
    except ImportError as error:
        raise RuntimeError(f"reading {path.name} needs the zstandard package") from error
    stat = path.stat()
    key = hashlib.sha256(f"{path.resolve()}:{stat.st_size}:{stat.st_mtime_ns}".encode()).hexdigest()[:12]
    out = cache / f"{path.stem}.{key}"
    if not out.exists():
        cache.mkdir(parents=True, exist_ok=True)
        # The process id keeps two runs that share a cache from writing into the same file.
        partial = out.with_name(f"{out.name}.{os.getpid()}.partial")
        try:
            with open(path, "rb") as packed, open(partial, "wb") as handle:
                with zstandard.ZstdDecompressor().stream_reader(packed, read_across_frames=True) as reader:
                    shutil.copyfileobj(reader, handle, 1 << 20)
            os.replace(partial, out)
        finally:
            partial.unlink(missing_ok=True)
    return out


def _open_shard(name: str, path: Path, limit: Optional[int]) -> _Shard:
    with open(path, "rb") as handle:
        head = handle.read(v2.SHARD_HEADER.size)
    if len(head) < v2.SHARD_HEADER.size or head[:5] not in (v2.SHARD_MAGIC, v2.SHARD_MAGIC_V3):
        raise ValueError(f"{path} is not an MDSX2 or MDSX3 file")
    magic, version, ruleset, players, obs, act, belief, flags, count = v2.SHARD_HEADER.unpack(head)
    if (magic, version, obs) not in (
        (v2.SHARD_MAGIC, v2.VERSION, v2.OBS_DIM_V2),
        (v2.SHARD_MAGIC_V3, v2.VERSION_V3, v2.OBS_DIM_V3),
    ) or (act, belief, flags) != (ACT_DIM, BELIEF_DIM, 0):
        raise ValueError(f"{path}: unsupported version {version}, dims {(obs, act, belief)} or flags {flags}")
    if ruleset >= len(RULESETS) or not 2 <= players <= v2.MAX_PLAYERS:
        raise ValueError(f"{path}: unknown ruleset {ruleset} or {players} players")
    size = path.stat().st_size
    if count == 0 and size > v2.SHARD_HEADER.size:
        raise ValueError(f"{path} is unfinished: its header says 0 samples but {size - v2.SHARD_HEADER.size} bytes "
                         "follow, so its export was interrupted. Export it again")
    if count * record_bytes(1, obs) > size:
        raise ValueError(f"{path} is truncated: {count} samples cannot fit")
    return _Shard(name, path, ruleset, players, obs, count, count if limit is None else min(count, limit))


@dataclass
class _Index:
    """The few fields needed without reading a record, plus per-game derived training targets (29 bytes per decision)."""

    starts: np.ndarray
    game: np.ndarray
    num_actions: np.ndarray
    flags: np.ndarray
    winner: np.ndarray
    spoiled_outcome: np.ndarray
    aux_turns_left: np.ndarray
    aux_set_swing: np.ndarray
    aux_set_swing_mask: np.ndarray
    game_len: np.ndarray
    td_target: Optional[np.ndarray] = None
    td_valid: Optional[np.ndarray] = None

    @staticmethod
    def empty(rows: int, num_players: int = 0, need_td: bool = False) -> "_Index":
        dtypes = (np.int64, np.uint32, np.uint16, np.uint16, np.int8, bool, np.float32, np.float32, bool, np.uint16)
        td_target = np.zeros((rows, num_players), np.float16) if need_td else None
        td_valid = np.zeros(rows, bool) if need_td else None
        return _Index(*(np.empty(rows, dtype) for dtype in dtypes), td_target=td_target, td_valid=td_valid)


def _compute_td_lambda(
    order: np.ndarray,
    starts: np.ndarray,
    ends: np.ndarray,
    exp: np.ndarray,
    last_exp: np.ndarray,
    seat: np.ndarray,
    abs_winner: np.ndarray,
    root: np.ndarray,
    num_players: int,
    td_lambda: float,
) -> Tuple[np.ndarray, np.ndarray]:
    """Computes seat-rotated backward TD(lambda) targets along each game's chronological sequence.

    Inputs `seat`, `abs_winner`, `root` are in original (unsorted) order; `order` sorts them by
    `(game, turn, row_index)`. Returns `(td_rel, td_valid)` in original order.
    """
    total = len(order)
    p = num_players
    lam = float(td_lambda)
    seat_ord = seat[order].astype(np.int64)
    win_ord = abs_winner[order].astype(np.int64)
    root_ord = root[order].astype(np.float32)

    mass = root_ord.sum(axis=1)
    has_root = mass > 1e-3
    root_norm = np.where(has_root[:, None], root_ord / np.maximum(mass, 1e-3)[:, None], 0.0)
    # Rotate each row's root_value from acting-seat-relative coordinates into absolute seat order:
    # abs_v[a] = rel_v[(a - seat) % P].
    inv_idx = (np.arange(p, dtype=np.int64)[None, :] - seat_ord[:, None]) % p
    abs_root = np.take_along_axis(root_norm, inv_idx, axis=1)

    idx = np.arange(total, dtype=np.int64)
    first_exp = np.minimum.reduceat(np.where(exp, idx, total), starts)
    has_exp = first_exp < total

    td_abs = np.zeros((total, p), dtype=np.float32)
    td_valid_ord = np.zeros(total, dtype=bool)

    # 1. Clean games (all rows) and post-exploration clean tails (t > last_exp): anchor at one_hot(abs_winner).
    tail_start = np.where(has_exp, last_exp + 1, starts)
    tail_end = ends - 1
    tail_ok = (tail_end >= tail_start) & (win_ord[tail_end] >= 0)
    active = np.flatnonzero(tail_ok)
    if len(active):
        g_cur = np.zeros((len(active), p), dtype=np.float32)
        g_cur[np.arange(len(active)), win_ord[tail_end[active]]] = 1.0
        td_abs[tail_end[active]] = g_cur
        td_valid_ord[tail_end[active]] = True
        k = 1
        while True:
            keep = (tail_end[active] - k) >= tail_start[active]
            if not keep.any():
                break
            active = active[keep]
            g_cur = g_cur[keep]
            pos = tail_end[active] - k
            nxt = pos + 1
            g_cur = np.where(has_root[nxt, None], (1.0 - lam) * abs_root[nxt] + lam * g_cur, g_cur)
            td_abs[pos] = g_cur
            td_valid_ord[pos] = True
            k += 1

    # 2. Pre-exploration prefix (t < first_exp) on explored games: truncated bootstrap from v_root[first_exp]
    # (or the latest preceding row with a valid root_value if v_root[first_exp] is absent), never the spoiled winner.
    counts = ends - starts
    first_exp_row = np.repeat(first_exp, counts)
    boot_pos = np.maximum.reduceat(np.where((idx <= first_exp_row) & has_root, idx, -1), starts)
    pre_ok = has_exp & (boot_pos > starts)
    active = np.flatnonzero(pre_ok)
    if len(active):
        g_cur = abs_root[boot_pos[active]].copy()
        pos = boot_pos[active] - 1
        td_abs[pos] = g_cur
        td_valid_ord[pos] = True
        k = 2
        while True:
            keep = (boot_pos[active] - k) >= starts[active]
            if not keep.any():
                break
            active = active[keep]
            g_cur = g_cur[keep]
            pos = boot_pos[active] - k
            nxt = pos + 1
            g_cur = np.where(has_root[nxt, None], (1.0 - lam) * abs_root[nxt] + lam * g_cur, g_cur)
            td_abs[pos] = g_cur
            td_valid_ord[pos] = True
            k += 1

    td_valid_ord &= ~exp
    # Rotate td_abs back to each row's acting seat perspective: rel_v[k] = abs_v[(seat + k) % P].
    fwd_idx = (seat_ord[:, None] + np.arange(p, dtype=np.int64)[None, :]) % p
    td_rel_ord = np.take_along_axis(td_abs, fwd_idx, axis=1)

    td_rel = np.empty((total, p), dtype=np.float16)
    td_valid = np.empty(total, dtype=bool)
    td_rel[order] = td_rel_ord.astype(np.float16)
    td_valid[order] = td_valid_ord
    return td_rel, td_valid


def _fill_game_targets(
    index: _Index,
    first: int,
    count: int,
    turn: np.ndarray,
    seat: np.ndarray,
    my_sets: np.ndarray,
    max_opp_sets: np.ndarray,
    tail_extra: Optional[Tuple[Any, ...]] = None,
    *,
    num_players: int = 0,
    td_lambda: float = 1.0,
    abs_winner: Optional[np.ndarray] = None,
    root: Optional[np.ndarray] = None,
) -> Tuple[int, int]:
    """Computes clean-tail masks, game lengths, auxiliary targets, and optional TD(lambda) targets for one shard.

    When `--max-samples` cuts a shard mid-game, `tail_extra` supplies the remaining headers of that final
    game so `spoiled_outcome`, `game_len`, `aux_turns_left`, `aux_set_swing`, and `td_target` reflect
    the true complete game. Returns `(num_games, sum_game_len)` for this shard.
    """
    if count == 0:
        return 0, 0
    part = slice(first, first + count)
    game = index.game[part]
    flags = index.flags[part]
    if tail_extra is not None:
        e_game, e_flags, e_turn, e_seat, e_my, e_opp = tail_extra[:6]
        game = np.concatenate((game, e_game))
        flags = np.concatenate((flags, e_flags))
        turn = np.concatenate((turn, e_turn))
        seat = np.concatenate((seat, e_seat))
        my_sets = np.concatenate((my_sets, e_my))
        max_opp_sets = np.concatenate((max_opp_sets, e_opp))
        if td_lambda < 1.0 and abs_winner is not None and root is not None:
            e_winner, e_root = tail_extra[6], tail_extra[7]
            abs_winner = np.concatenate((abs_winner, e_winner))
            root = np.concatenate((root, e_root))
    total = len(game)

    order = np.lexsort((np.arange(total, dtype=np.int64), turn, game))
    g = game[order]
    t = turn[order]
    exp = (flags[order] & v2.EXPLORED) != 0
    starts = np.concatenate(([0], np.flatnonzero(g[1:] != g[:-1]) + 1))
    ends = np.concatenate((starts[1:], [total]))
    counts = ends - starts
    idx = np.arange(total, dtype=np.int64)

    clamped_counts = np.clip(counts, 1, 65535).astype(np.uint16)
    game_len = np.empty(total, dtype=np.uint16)
    game_len[order] = np.repeat(clamped_counts, counts)
    index.game_len[part] = game_len[:count]

    last_exp = np.maximum.reduceat(np.where(exp, idx, -1), starts)
    spoiled = np.empty(total, dtype=bool)
    spoiled[order] = idx <= np.repeat(last_exp, counts)
    index.spoiled_outcome[part] = spoiled[:count]

    max_turn = np.repeat(t[ends - 1], counts)
    turns_left = np.empty(total, dtype=np.float32)
    turns_left[order] = np.clip((max_turn.astype(np.float32) - t.astype(np.float32)) / 30.0, 0.0, 2.0)
    index.aux_turns_left[part] = turns_left[:count]

    gs_order = np.lexsort((np.arange(total, dtype=np.int64), turn, seat, game))
    g_gs = game[gs_order]
    s_gs = seat[gs_order]
    change = (g_gs[1:] != g_gs[:-1]) | (s_gs[1:] != s_gs[:-1])
    gs_starts = np.concatenate(([0], np.flatnonzero(change) + 1))
    gs_ends = np.concatenate((gs_starts[1:], [total]))
    gs_counts = gs_ends - gs_starts
    margin = (my_sets[gs_order].astype(np.float32) - max_opp_sets[gs_order].astype(np.float32)) / 3.0
    final_margin = np.repeat(margin[gs_ends - 1], gs_counts)
    is_final = np.zeros(total, dtype=bool)
    is_final[gs_ends - 1] = True
    swing_mask = ~is_final & ~spoiled[gs_order]
    swing = np.where(swing_mask, np.clip(final_margin - margin, -1.0, 1.0), 0.0).astype(np.float32)
    aux_set_swing = np.empty(total, dtype=np.float32)
    aux_set_swing_mask = np.empty(total, dtype=bool)
    aux_set_swing[gs_order] = swing
    aux_set_swing_mask[gs_order] = swing_mask
    index.aux_set_swing[part] = aux_set_swing[:count]
    index.aux_set_swing_mask[part] = aux_set_swing_mask[:count]

    if td_lambda < 1.0 and index.td_target is not None and index.td_valid is not None:
        assert abs_winner is not None and root is not None
        td_rel, td_valid = _compute_td_lambda(
            order, starts, ends, exp, last_exp, seat, abs_winner, root, num_players, td_lambda)
        index.td_target[part] = td_rel[:count]
        index.td_valid[part] = td_valid[:count]

    return int(len(counts)), int(clamped_counts.sum(dtype=np.int64))


def _scan(shard: _Shard, index: _Index, first: int, td_lambda: float = 1.0) -> Tuple[int, int]:
    """Fills `index[first:first + shard.wanted]` in one pass over the file."""
    path, wanted = shard.path, shard.wanted
    need_td = td_lambda < 1.0
    turn = np.empty(wanted, np.uint16)
    seat = np.empty(wanted, np.uint8)
    my_sets = np.empty(wanted, np.uint8)
    max_opp_sets = np.empty(wanted, np.uint8)
    abs_winner = np.empty(wanted, np.int8) if need_td else None
    root = np.empty((wanted, shard.num_players), np.float32) if need_td else None
    tail_extra: Optional[Tuple[Any, ...]] = None
    with open(path, "rb") as handle:
        handle.seek(v2.SHARD_HEADER.size)
        base, tail, i = v2.SHARD_HEADER.size, b"", 0
        while i < wanted:
            fresh = handle.read(_SCAN_BYTES)
            if not fresh:
                raise ValueError(f"{path} is truncated: header says {shard.count} samples, found {i}")
            data = tail + fresh
            del fresh
            at, found = 0, []
            while i + len(found) < wanted and at + v2.RECORD.itemsize <= len(data):
                end = at + record_bytes(data[at + 4] | data[at + 5] << 8, shard.obs_dim)
                if end > len(data):
                    break
                found.append(at)
                at = end
            if found:
                starts = np.array(found, np.int64)
                heads = _windows(np.frombuffer(data, np.uint8), starts, v2.RECORD.itemsize, v2.RECORD)[:, 0]
                _check_heads(path, heads, shard.num_players)
                part = slice(first + i, first + i + len(found))
                local = slice(i, i + len(found))
                index.starts[part] = starts + base
                index.game[part] = heads["game_id"]
                index.num_actions[part] = heads["num_actions"]
                index.flags[part] = heads["flags"]
                index.winner[part] = relative_winner(heads["winner"], heads["seat"], shard.num_players)
                turn[local] = heads["turn"]
                seat[local] = heads["seat"]
                my_sets[local] = heads["my_sets"]
                max_opp_sets[local] = heads["max_opp_sets"]
                if need_td:
                    assert abs_winner is not None and root is not None
                    abs_winner[local] = heads["winner"]
                    root[local] = heads["root_value"][:, :shard.num_players]
                i += len(found)
            base, tail = base + at, data[at:]
        if 0 < wanted < shard.count:
            tail_game = int(index.game[first + wanted - 1])
            seen, done = wanted, False
            extra_parts: List[np.ndarray] = []
            while not done and seen < shard.count:
                at, found = 0, []
                while seen + len(found) < shard.count and at + v2.RECORD.itemsize <= len(tail):
                    end = at + record_bytes(tail[at + 4] | tail[at + 5] << 8, shard.obs_dim)
                    if end > len(tail):
                        break
                    found.append(at)
                    at = end
                if found:
                    starts = np.array(found, np.int64)
                    heads = _windows(np.frombuffer(tail, np.uint8), starts, v2.RECORD.itemsize, v2.RECORD)[:, 0]
                    mismatch = np.flatnonzero(heads["game_id"] != tail_game)
                    if len(mismatch):
                        heads = heads[:int(mismatch[0])]
                        done = True
                    if len(heads):
                        _check_heads(path, heads, shard.num_players)
                        extra_parts.append(heads.copy())
                    seen += len(found)
                    tail = tail[at:]
                if not done and seen < shard.count:
                    fresh = handle.read(_SCAN_BYTES)
                    if not fresh:
                        raise ValueError(f"{path} is truncated: header says {shard.count} samples, found {seen}")
                    tail = tail + fresh
            if extra_parts:
                extra = np.concatenate(extra_parts)
                if need_td:
                    tail_extra = (extra["game_id"], extra["flags"], extra["turn"], extra["seat"],
                                  extra["my_sets"], extra["max_opp_sets"], extra["winner"],
                                  extra["root_value"][:, :shard.num_players])
                else:
                    tail_extra = (extra["game_id"], extra["flags"], extra["turn"], extra["seat"],
                                  extra["my_sets"], extra["max_opp_sets"])
        size = path.stat().st_size
        if wanted == shard.count and base != size:
            raise ValueError(f"{path} has {size - base} bytes after its last sample")
    return _fill_game_targets(
        index, first, wanted, turn, seat, my_sets, max_opp_sets, tail_extra,
        num_players=shard.num_players, td_lambda=td_lambda, abs_winner=abs_winner, root=root)


def _check_heads(path: Path, heads: np.ndarray, players: int) -> None:
    if (heads["num_actions"] == 0).any() or (heads["chosen"] >= heads["num_actions"]).any():
        raise ValueError(f"{path}: a chosen action is outside its legal action list")
    if (heads["seat"] >= players).any() or (heads["winner"] >= players).any() or (heads["winner"] < -1).any():
        raise ValueError(f"{path}: a seat or winner is outside the table")
    root = heads["root_value"]
    if not (np.isfinite(root).all() and (root >= 0).all() and (root.sum(1) <= 1.01).all()):
        raise ValueError(f"{path}: a root value is not a win chance per seat")


@dataclass
class Rows:
    """Some decisions with their actions packed back to back. Row `i` owns `offsets[i]:offsets[i + 1]`."""

    index: Any
    obs: Any
    offsets: Any
    chosen: Any
    winner: Any
    explored: Any
    root: Any
    belief: Any
    belief_mask: Any
    acts: Any
    codes: Any
    q: Any
    se: Any
    worlds: Any
    twin: Any
    prior: Any
    spoiled_outcome: Any
    aux_turns_left: Any
    aux_set_swing: Any
    aux_set_swing_mask: Any
    game_len: Any
    td_target: Any = None
    td_valid: Any = None

    def __len__(self) -> int:
        return len(self.obs)

    def to(self, device: torch.device) -> "Rows":
        return Rows(*(
            None if getattr(self, f.name) is None else _upload(getattr(self, f.name), device)
            for f in fields(self)
        ))


@functools.lru_cache(None)
def _staging() -> Tensor:
    return torch.empty(_STAGING_BYTES, dtype=torch.uint8, pin_memory=True)


def _upload(array: np.ndarray, device: torch.device) -> Tensor:
    """Copies through one small pinned buffer, so host memory stays bounded."""
    source = torch.from_numpy(array)
    if device.type != "cuda":
        return source.to(device)
    pinned = _staging()
    out = torch.empty(source.shape, dtype=source.dtype, device=device)
    if source.numel():
        flat, target = source.reshape(-1).view(torch.uint8), out.view(-1).view(torch.uint8)
        for lo in range(0, len(flat), _STAGING_BYTES):
            part = flat[lo:lo + _STAGING_BYTES]
            pinned[:len(part)].copy_(part)
            target[lo:lo + len(part)].copy_(pinned[:len(part)])
    return out


class BatchV2(NamedTuple):
    """`twin` maps an action to the first action of its twin group. `winner` is relative, -1 for a draw."""

    index: Tensor
    obs: Tensor
    acts: Tensor
    codes: Tensor
    act_mask: Tensor
    q: Tensor
    se: Tensor
    worlds: Tensor
    twin: Tensor
    prior: Tensor
    chosen: Tensor
    winner: Tensor
    explored: Tensor
    root: Tensor
    belief: Tensor
    belief_mask: Tensor
    spoiled_outcome: Optional[Tensor] = None
    aux_turns_left: Optional[Tensor] = None
    aux_set_swing: Optional[Tensor] = None
    aux_set_swing_mask: Optional[Tensor] = None
    game_len: Optional[Tensor] = None
    td_target: Optional[Tensor] = None
    td_valid: Optional[Tensor] = None


def _bits(words: Tensor) -> Tensor:
    return ((words[:, None] >> torch.arange(BELIEF_DIM, device=words.device)) & 1).float()


def make_batch(rows: Rows, pick: Tensor) -> BatchV2:
    """Pads the action lists of the picked rows, on whatever device `rows` lives on."""
    starts = rows.offsets[pick]
    counts = rows.offsets[pick + 1] - starts
    span = torch.arange(int(counts.max()), device=pick.device)
    mask = span < counts[:, None]
    at = torch.where(mask, starts[:, None] + span, 0)

    def pad(values: Tensor) -> Tensor:
        return values[at].masked_fill(~mask.reshape(*mask.shape, *[1] * (values.dim() - 1)), 0)

    return BatchV2(
        rows.index[pick], rows.obs[pick].float(), pad(rows.acts).float(), pad(rows.codes).long(), mask,
        pad(rows.q), pad(rows.se), pad(rows.worlds).float(), pad(rows.twin).long(), pad(rows.prior).float(),
        rows.chosen[pick], rows.winner[pick], rows.explored[pick], rows.root[pick], _bits(rows.belief[pick]),
        _bits(rows.belief_mask[pick]), rows.spoiled_outcome[pick], rows.aux_turns_left[pick],
        rows.aux_set_swing[pick], rows.aux_set_swing_mask[pick], rows.game_len[pick],
        rows.td_target[pick].float() if rows.td_target is not None else None,
        rows.td_valid[pick] if rows.td_valid is not None else None)


def _first_twin(label: np.ndarray, owner: np.ndarray, within: np.ndarray, offsets: np.ndarray) -> np.ndarray:
    """Position of the first action in each decision that carries the same twin label."""
    twin = label.astype(np.int64)
    if (twin <= within).all() and (twin[offsets[owner] + twin] == twin).all():
        return twin
    _, first, group = np.unique(owner * 65536 + twin, return_index=True, return_inverse=True)
    return first[group.reshape(-1)] - offsets[owner]


def _hash(ids: np.ndarray, seed: int) -> np.ndarray:
    """SplitMix64, scaled to `[0, 1)`."""
    with np.errstate(over="ignore"):
        x = ids.astype(np.uint64) + np.uint64(seed) * np.uint64(0x9E3779B97F4A7C15) + np.uint64(0x9E3779B97F4A7C15)
        x = (x ^ (x >> np.uint64(30))) * np.uint64(0xBF58476D1CE4E5B9)
        x = (x ^ (x >> np.uint64(27))) * np.uint64(0x94D049BB133111EB)
    return ((x ^ (x >> np.uint64(31))) >> np.uint64(11)).astype(np.float64) / 2.0**53


class ShardDataset:
    """Index over one or more shards. Row numbers run across the shards in the given order."""

    def __init__(self, shards: List[_Shard], buffer_bytes: int = 384 << 20, td_lambda: float = 1.0):
        if len({(s.ruleset, s.num_players) for s in shards}) != 1:
            raise ValueError("the shards must hold samples of one ruleset and player count")
        if len({s.obs_dim for s in shards}) != 1:
            dims = sorted({s.obs_dim for s in shards})
            raise ValueError(f"the shards must share one obs_dim, got {dims}")
        if not 0.0 <= td_lambda <= 1.0:
            raise ValueError(f"td_lambda must be between 0 and 1, got {td_lambda}")
        self.shards, self.buffer_bytes = shards, buffer_bytes
        self.ruleset, self.num_players = RULESETS[shards[0].ruleset], shards[0].num_players
        self.obs_dim = shards[0].obs_dim
        self.td_lambda = float(td_lambda)
        self.first = np.cumsum([0, *(s.wanted for s in shards)])
        index = _Index.empty(int(self.first[-1]), num_players=self.num_players, need_td=self.td_lambda < 1.0)
        total_games = 0
        total_game_len = 0
        for shard, first in zip(shards, self.first):
            n_games, sum_len = _scan(shard, index, int(first), self.td_lambda)
            total_games += n_games
            total_game_len += sum_len
        self.starts, self.game, self.num_actions = index.starts, index.game, index.num_actions
        self.flags, self.relative_winner = index.flags, index.winner
        self.spoiled_outcome = index.spoiled_outcome
        self.aux_turns_left = index.aux_turns_left
        self.aux_set_swing = index.aux_set_swing
        self.aux_set_swing_mask = index.aux_set_swing_mask
        self.game_len = index.game_len
        self.td_target = index.td_target
        self.td_valid = index.td_valid
        self.mean_game_len = float(total_game_len / max(total_games, 1))
        raw_w = np.clip(np.sqrt(self.mean_game_len / np.maximum(self.game_len.astype(np.float64), 1.0)), 0.35, 2.0)
        self.inv_sqrt_weight_mean = float(raw_w.mean()) if len(raw_w) else 1.0

    @staticmethod
    def open(paths: Sequence[Path], cache: Path, max_samples: Optional[int] = None,
             buffer_mb: int = 384, td_lambda: float = 1.0) -> "ShardDataset":
        shards: List[_Shard] = []
        left = max_samples
        for path in paths:
            if left == 0:
                break
            shard = _open_shard(Path(path).name, plain_shard(Path(path), cache), left)
            if shard.wanted:
                shards.append(shard)
            left = left - shard.wanted if left is not None else None
        if not shards:
            raise ValueError("no samples found")
        return ShardDataset(shards, buffer_mb << 20, td_lambda=td_lambda)

    def __len__(self) -> int:
        return len(self.game)

    @functools.cached_property
    def shard_ids(self) -> List[List[Any]]:
        """Name, sample count and index digest of each shard, in order. Moving the files changes nothing."""
        out: List[List[Any]] = []
        for shard, lo, hi in zip(self.shards, self.first, self.first[1:]):
            digest = hashlib.sha256()
            for column in (self.game, self.num_actions, self.flags, self.relative_winner):
                digest.update(column[lo:hi])
            out.append([shard.name, shard.wanted, digest.hexdigest()[:16]])
        return out

    def duplicate_games(self) -> Tuple[np.ndarray, List[str]]:
        """Game ids found in more than one shard, and the names of those shards."""
        games = [np.unique(self.game[lo:hi]) for lo, hi in zip(self.first, self.first[1:])]
        ids, uses = np.unique(np.concatenate(games), return_counts=True)
        shared = ids[uses > 1]
        return shared, [s.name for s, own in zip(self.shards, games) if np.isin(shared, own, assume_unique=True).any()]

    def bytes_of(self, rows: Any = slice(None)) -> int:
        counts = self.num_actions[rows]
        return record_bytes(0, self.obs_dim) * len(counts) + _PER_ACTION * int(counts.sum(dtype=np.int64))

    def split(self, val_fraction: float, seed: int = 0) -> Tuple[np.ndarray, np.ndarray]:
        """Rows for training and validation. A game id lands on one side in every shard that uses it."""
        if (self.game == self.game[0]).all():
            raise ValueError("the dataset needs at least two games")
        score = np.empty(len(self), np.float64)
        for lo in range(0, len(self), 1 << 20):
            score[lo:lo + (1 << 20)] = _hash(self.game[lo:lo + (1 << 20)], seed)
        val = score < val_fraction
        if not val.any():
            val = self.game == self.game[score.argmin()]
        elif val.all():
            val = self.game != self.game[score.argmax()]
        return np.flatnonzero(~val), np.flatnonzero(val)

    def load(self, rows: np.ndarray, stopping: Callable[[], bool] = lambda: False) -> Optional[Rows]:
        """Reads the given ascending rows, or returns None if told to stop.

        Records are parsed in small pieces straight into their final arrays, so this needs little more
        memory than its result.
        """
        counts = self.num_actions[rows].astype(np.int64)
        offsets = np.concatenate([[0], np.cumsum(counts)])
        sizes = record_bytes(counts, self.obs_dim)
        n, total = len(rows), int(offsets[-1])
        out = Rows(
            index=rows, offsets=offsets, obs=np.empty((n, self.obs_dim), "<f2"), chosen=np.empty(n, np.int64),
            winner=np.empty(n, np.int64), explored=np.empty(n, bool), root=np.empty((n, self.num_players), np.float32),
            belief=np.empty(n, np.int64), belief_mask=np.empty(n, np.int64), acts=np.empty((total, ACT_DIM), "<f2"),
            codes=np.empty((total, v2.CODE_WIDTH), np.uint8), q=np.empty(total, np.float32),
            se=np.empty(total, np.float32), worlds=np.empty(total, np.int32), twin=np.empty(total, np.int32),
            prior=np.empty(total, "<f2"), spoiled_outcome=self.spoiled_outcome[rows],
            aux_turns_left=self.aux_turns_left[rows], aux_set_swing=self.aux_set_swing[rows],
            aux_set_swing_mask=self.aux_set_swing_mask[rows],
            game_len=self.game_len[rows].astype(np.int32),
            td_target=self.td_target[rows] if self.td_target is not None else None,
            td_valid=self.td_valid[rows] if self.td_valid is not None else None)
        cuts = np.flatnonzero(np.diff((np.cumsum(sizes) - sizes) // _PARSE_BYTES)) + 1
        pieces = list(zip([0, *cuts], [*cuts, n]))
        scratch = np.empty(max(int(sizes[lo:hi].sum()) for lo, hi in pieces), np.uint8)
        handles: List[Any] = [None] * len(self.shards)
        try:
            for lo, hi in pieces:
                if stopping():
                    return None
                at = np.cumsum(sizes[lo:hi]) - sizes[lo:hi]
                self._read(handles, rows[lo:hi], sizes[lo:hi], at, scratch)
                self._parse(scratch, at, counts[lo:hi], out, lo, int(offsets[lo]))
        finally:
            for handle in handles:
                if handle:
                    handle.close()
        return out

    def _read(self, handles: List[Any], rows: np.ndarray, sizes: np.ndarray, at: np.ndarray, raw: np.ndarray) -> None:
        """Reads the records into `raw` back to back. Neighbours in a file are read together."""
        shard = np.searchsorted(self.first, rows, "right") - 1
        starts = self.starts[rows]
        breaks = np.flatnonzero((starts[1:] != starts[:-1] + sizes[:-1]) | (shard[1:] != shard[:-1])) + 1
        view = memoryview(raw)
        for lo, hi in zip([0, *breaks], [*breaks, len(rows)]):
            which = int(shard[lo])
            handle = handles[which] = handles[which] or open(self.shards[which].path, "rb", buffering=0)
            handle.seek(int(starts[lo]))
            part = view[int(at[lo]):int(at[hi - 1] + sizes[hi - 1])]
            while len(part):
                got = handle.readinto(part)
                if not got:
                    raise ValueError(f"{self.shards[which].path} shrank while it was being read")
                part = part[got:]

    def _parse(self, raw: np.ndarray, at: np.ndarray, counts: np.ndarray, out: Rows, row: int, action: int) -> None:
        """Unpacks the records at `at` into `out`, from decision `row` and action `action` on."""
        offsets = np.concatenate([[0], np.cumsum(counts)])
        here, moves = slice(row, row + len(at)), slice(action, action + int(offsets[-1]))
        owner = np.repeat(np.arange(len(at)), counts)
        within = np.arange(offsets[-1]) - offsets[owner]
        obs_bytes = 2 * self.obs_dim
        section = at + v2.RECORD.itemsize + obs_bytes
        out.acts[moves] = _windows(raw, section[owner] + within * _ACT_BYTES, _ACT_BYTES, "<f2")
        section = section + counts * _ACT_BYTES
        codes = _windows(raw, section[owner] + within * v2.CODE_WIDTH, v2.CODE_WIDTH, np.uint8)
        section = section + counts * v2.CODE_WIDTH
        search = _windows(raw, section[owner] + within * v2.SEARCH.itemsize, v2.SEARCH.itemsize, v2.SEARCH)[:, 0]
        section = section + counts * v2.SEARCH.itemsize
        prior = _windows(raw, section[owner] + within * 2, 2, "<f2")[:, 0]

        if (codes.max(0) >= np.array(v2.CODE_LIMITS)).any():
            raise ValueError("an action code is out of range")
        searched = search["worlds"] > 0
        q, se = (np.where(searched, search[name], 0.0).astype(np.float32) for name in ("q", "se"))
        if not (np.isfinite(q).all() and np.isfinite(se).all() and np.isfinite(prior).all() and (prior >= 0).all()):
            raise ValueError("a search value or prior is not a usable number")
        if ((q < _Q_RANGE[0]) | (q > _Q_RANGE[1])).any():
            raise ValueError(f"a searched mean Q is not a win chance: they span {q.min():.4g} to {q.max():.4g}")
        out.codes[moves], out.q[moves], out.se[moves], out.prior[moves] = codes, q, se, prior
        out.worlds[moves] = search["worlds"]
        out.twin[moves] = _first_twin(search["twin"], owner, within, offsets)

        head = _windows(raw, at, v2.RECORD.itemsize, v2.RECORD)[:, 0]
        out.obs[here] = _windows(raw, at + v2.RECORD.itemsize, obs_bytes, "<f2")
        out.chosen[here] = head["chosen"]
        out.winner[here] = relative_winner(head["winner"], head["seat"], self.num_players)
        out.explored[here] = (head["flags"] & v2.EXPLORED) != 0
        out.root[here] = head["root_value"][:, :self.num_players]
        out.belief[here], out.belief_mask[here] = head["belief"].astype(np.int64), head["belief_mask"].astype(np.int64)

    def plan(self, rows: np.ndarray, batch_size: int, seed: Optional[Tuple[int, ...]] = None) -> "Plan":
        """Splits rows into buffers and batches, shuffled if a seed is given."""
        blocks = np.split(rows, range(_BLOCK_ROWS, len(rows), _BLOCK_ROWS))
        if seed is not None:
            order = np.random.default_rng(seed).permutation(len(blocks))
            blocks = [blocks[i] for i in order]
        sizes = np.array([self.bytes_of(b) for b in blocks])
        owner = (np.cumsum(sizes) - sizes) // self.buffer_bytes
        cuts = np.flatnonzero(np.diff(owner)) + 1
        buffers = [np.sort(np.concatenate(blocks[lo:hi])) for lo, hi in zip([0, *cuts], [*cuts, len(blocks)])]
        return Plan(self, buffers, batch_size, seed)


@dataclass(frozen=True)
class Plan:
    """One pass over some rows. The same arguments always give the same batches."""

    data: ShardDataset
    buffers: List[np.ndarray]
    batch_size: int
    seed: Optional[Tuple[int, ...]]

    def _batches_in(self, buffer: np.ndarray) -> int:
        return -(-len(buffer) // self.batch_size)

    def __len__(self) -> int:
        return sum(self._batches_in(b) for b in self.buffers)

    def batches(self, device: torch.device, skip: int = 0,
                stopping: Callable[[], bool] = lambda: False) -> Iterator[BatchV2]:
        """Yields the batches after the first `skip`, loading one buffer ahead. Ends early if told to stop."""
        todo: List[Tuple[int, int]] = []
        for i, buffer in enumerate(self.buffers):
            n = self._batches_in(buffer)
            if skip < n:
                todo.append((i, skip))
            skip = max(0, skip - n)
        closed = threading.Event()

        def quitting() -> bool:
            return closed.is_set() or stopping()

        with ThreadPoolExecutor(1) as pool:
            try:
                ahead = pool.submit(self.data.load, self.buffers[todo[0][0]], quitting) if todo else None
                for turn, (i, done) in enumerate(todo):
                    # Windows cannot interrupt a wait without a timeout.
                    while not wait([ahead], 0.1).done:
                        if quitting():
                            return
                    loaded = ahead.result()
                    if loaded is None:
                        return
                    rows, ahead = None, None
                    rows, loaded = loaded.to(device), None
                    if turn + 1 < len(todo):
                        ahead = pool.submit(self.data.load, self.buffers[todo[turn + 1][0]], quitting)
                    order = np.arange(len(rows))
                    if self.seed is not None:
                        order = np.random.default_rng((*self.seed, i)).permutation(len(rows))
                    for pick in np.array_split(order, self._batches_in(self.buffers[i]))[done:]:
                        yield make_batch(rows, torch.from_numpy(pick).to(device))
            finally:
                closed.set()


class _ProcessMemory(ctypes.Structure):
    """`PROCESS_MEMORY_COUNTERS` of the Windows API."""

    _fields_ = [("cb", ctypes.c_uint32), ("PageFaultCount", ctypes.c_uint32),
                *((name, ctypes.c_size_t) for name in (
                    "PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage",
                    "QuotaPeakNonPagedPoolUsage", "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage"))]


def _windows_peak(kernel32: Any) -> Optional[int]:
    kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    query = kernel32.K32GetProcessMemoryInfo
    query.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
    counters = _ProcessMemory(cb=ctypes.sizeof(_ProcessMemory))
    if not query(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
        return None
    return counters.PeakWorkingSetSize


def peak_ram_gb() -> Optional[float]:
    if os.name == "nt":
        peak = _windows_peak(ctypes.WinDLL("kernel32"))
        return peak / 2**30 if peak is not None else None
    import resource

    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak / (2**30 if sys.platform == "darwin" else 2**20)


def pack_record(obs: np.ndarray, acts: np.ndarray, codes: np.ndarray, search: np.ndarray, prior: np.ndarray,
                **head: Any) -> bytes:
    """Encodes one decision. `head` takes the `RECORD` fields other than `num_actions`."""
    record = np.zeros((), v2.RECORD)
    record["num_actions"] = len(acts)
    for name, value in head.items():
        record[name] = value
    return b"".join([record.tobytes(), obs.astype("<f2").tobytes(), acts.astype("<f2").tobytes(),
                     codes.astype(np.uint8).tobytes(), search.astype(v2.SEARCH).tobytes(),
                     prior.astype("<f2").tobytes()])


def write_shard(path: Path, ruleset: str, num_players: int, records: Sequence[bytes],
                obs_dim: int = OBS_DIM) -> Path:
    if obs_dim == v2.OBS_DIM_V3:
        magic, version = v2.SHARD_MAGIC_V3, v2.VERSION_V3
    elif obs_dim == v2.OBS_DIM_V2:
        magic, version = v2.SHARD_MAGIC, v2.VERSION
    else:
        raise ValueError(f"unsupported obs_dim {obs_dim}")
    path.parent.mkdir(parents=True, exist_ok=True)
    header = v2.SHARD_HEADER.pack(magic, version, RULESETS.index(ruleset), num_players, obs_dim, ACT_DIM,
                                  BELIEF_DIM, 0, len(records))
    path.write_bytes(header + b"".join(records))
    return path


def write_synthetic(path: Path, ruleset: str = "no_mercy", num_players: int = 2, games: int = 120,
                    seed: int = 7, obs_dim: int = OBS_DIM) -> Path:
    """Random states where the best action, the winner and the beliefs can be learned from the inputs."""
    rng = np.random.default_rng(seed)
    records = []
    for game in range(games):
        winner = int(rng.integers(num_players)) if rng.random() > 0.05 else -1
        for turn in range(1, int(rng.integers(6, 20))):
            seat = (turn - 1) % num_players
            n = int(rng.integers(2, 14))
            obs = rng.random(obs_dim)
            obs[0] = float(winner == seat)
            acts = rng.random((n, ACT_DIM)) * 0.1
            acts[:, 41] = rng.random(n)
            codes = np.stack([rng.integers(limit, size=n) for limit in v2.CODE_LIMITS], 1)
            codes[:, 0] %= 1 << (num_players - 1)
            search = np.zeros(n, v2.SEARCH)
            search["twin"] = np.arange(n)
            if n > 3:
                acts[1], codes[1], search["twin"][1] = acts[0], codes[0], search["twin"][0]
            flags = v2.EXPLORED * int(rng.random() < 0.05)
            root = np.zeros(4)
            if rng.random() < 0.5:
                flags |= v2.SEARCHED
                search["q"], search["se"], search["worlds"] = 0.4 + 0.2 * acts[:, 41], 0.02, 64
                root[:num_players] = 0.3 / (num_players - 1)
                root[(winner - seat) % num_players if winner >= 0 else 0] = 0.7
                root /= root.sum()
            active = (1 << 16 * (num_players - 1)) - 1
            belief = sum(1 << i for i in range(BELIEF_DIM) if obs[94 + i] > 0.7) & active
            records.append(pack_record(
                obs, acts, codes, search, np.full(n, 1.0 / n), game_id=game, chosen=int(acts[:, 41].argmax()),
                seat=seat, winner=winner, my_sets=turn // 7, max_opp_sets=turn // 6, turn=turn, flags=flags,
                belief=belief, belief_mask=active, root_value=root))
    return write_shard(path, ruleset, num_players, records, obs_dim=obs_dim)
