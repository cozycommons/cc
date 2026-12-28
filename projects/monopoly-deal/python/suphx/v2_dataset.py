"""Streams `MDSX2` shards: a small index stays in memory and records are read in shuffled buffers."""

from __future__ import annotations

import functools
import hashlib
import os
import shutil
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, fields
from pathlib import Path
from typing import Any, Iterator, List, NamedTuple, Optional, Sequence, Tuple

import numpy as np
import torch
from numpy.lib.stride_tricks import sliding_window_view
from torch import Tensor

from . import v2_layout as v2
from .layout import ACT_DIM, BELIEF_DIM, OBS_DIM, RULESETS
from .vec_env import relative_winner

_OBS_BYTES = 2 * OBS_DIM
_ACT_BYTES = 2 * ACT_DIM
_FIXED = v2.RECORD.itemsize + _OBS_BYTES
_PER_ACTION = _ACT_BYTES + v2.CODE_WIDTH + v2.SEARCH.itemsize + 2
_SCAN_BYTES = 64 << 20
_STAGING_BYTES = 64 << 20
_BLOCK_ROWS = 512


def record_bytes(num_actions: Any) -> Any:
    return _FIXED + num_actions * _PER_ACTION


def _windows(raw: np.ndarray, at: np.ndarray, width: int, dtype: Any) -> np.ndarray:
    """Copies `width` bytes from each offset and views them as `dtype`. Offsets need no alignment."""
    return sliding_window_view(raw, width)[at].reshape(len(at), width).view(dtype)


@dataclass(frozen=True)
class _Shard:
    path: Path
    ruleset: int
    num_players: int
    starts: np.ndarray
    head: np.ndarray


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
        partial = out.with_name(out.name + ".partial")
        with open(path, "rb") as packed, open(partial, "wb") as handle:
            with zstandard.ZstdDecompressor().stream_reader(packed, read_across_frames=True) as reader:
                shutil.copyfileobj(reader, handle, 1 << 20)
        os.replace(partial, out)
    return out


def _scan(path: Path, limit: Optional[int]) -> _Shard:
    size = path.stat().st_size
    with open(path, "rb") as handle:
        head = handle.read(v2.SHARD_HEADER.size)
        if len(head) < v2.SHARD_HEADER.size or head[:5] != v2.SHARD_MAGIC:
            raise ValueError(f"{path} is not an MDSX2 file")
        _, version, ruleset, players, obs, act, belief, flags, count = v2.SHARD_HEADER.unpack(head)
        if (version, obs, act, belief, flags) != (v2.VERSION, OBS_DIM, ACT_DIM, BELIEF_DIM, 0):
            raise ValueError(f"{path}: unsupported version {version}, dims {(obs, act, belief)} or flags {flags}")
        if ruleset >= len(RULESETS) or not 2 <= players <= v2.MAX_PLAYERS:
            raise ValueError(f"{path}: unknown ruleset {ruleset} or {players} players")
        if count * record_bytes(1) > size:
            raise ValueError(f"{path} is truncated: {count} samples cannot fit")
        wanted = min(count, limit) if limit else count
        starts = np.empty(wanted, np.int64)
        heads = np.empty(wanted, v2.RECORD)
        base, tail, i = v2.SHARD_HEADER.size, b"", 0
        while i < wanted:
            fresh = handle.read(_SCAN_BYTES)
            if not fresh:
                raise ValueError(f"{path} is truncated: header says {count} samples, found {i}")
            data = tail + fresh
            at, first = 0, i
            while i < wanted and at + v2.RECORD.itemsize <= len(data):
                end = at + record_bytes(data[at + 4] | data[at + 5] << 8)
                if end > len(data):
                    break
                starts[i] = at
                at = end
                i += 1
            if i > first:
                raw = np.frombuffer(data, np.uint8)
                heads[first:i] = _windows(raw, starts[first:i], v2.RECORD.itemsize, v2.RECORD)[:, 0]
                starts[first:i] += base
            base, tail = base + at, data[at:]
        if wanted == count and base != size:
            raise ValueError(f"{path} has {size - base} bytes after its last sample")
    _check_heads(path, heads, players)
    return _Shard(path, ruleset, players, starts, heads)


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

    def __len__(self) -> int:
        return len(self.obs)

    def to(self, device: torch.device) -> "Rows":
        return Rows(*(_upload(getattr(self, f.name), device) for f in fields(self)))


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
        _bits(rows.belief_mask[pick]))


def _hash(ids: np.ndarray, seed: int) -> np.ndarray:
    """SplitMix64, scaled to `[0, 1)`."""
    with np.errstate(over="ignore"):
        x = ids.astype(np.uint64) + np.uint64(seed) * np.uint64(0x9E3779B97F4A7C15) + np.uint64(0x9E3779B97F4A7C15)
        x = (x ^ (x >> np.uint64(30))) * np.uint64(0xBF58476D1CE4E5B9)
        x = (x ^ (x >> np.uint64(27))) * np.uint64(0x94D049BB133111EB)
    return ((x ^ (x >> np.uint64(31))) >> np.uint64(11)).astype(np.float64) / 2.0**53


@dataclass
class ShardDataset:
    """Index over one or more shards. Row numbers run across the shards in the given order."""

    shards: List[_Shard]
    buffer_bytes: int = 384 << 20
    ruleset: str = field(init=False)
    num_players: int = field(init=False)

    def __post_init__(self) -> None:
        if len({(s.ruleset, s.num_players) for s in self.shards}) != 1:
            raise ValueError("the shards must hold samples of one ruleset and player count")
        self.ruleset, self.num_players = RULESETS[self.shards[0].ruleset], self.shards[0].num_players
        self.first = np.cumsum([0, *(len(s.starts) for s in self.shards)])
        self.head = np.concatenate([s.head for s in self.shards])
        self.starts = np.concatenate([s.starts for s in self.shards])
        self.sizes = record_bytes(self.head["num_actions"].astype(np.int64))
        self.game = self.head["game_id"]
        self.shards = [_Shard(s.path, s.ruleset, s.num_players, s.starts[:0], s.head[:0]) for s in self.shards]

    @staticmethod
    def open(paths: Sequence[Path], cache: Path, max_samples: Optional[int] = None,
             buffer_mb: int = 384) -> "ShardDataset":
        shards: List[_Shard] = []
        left = max_samples
        for path in paths:
            if left == 0:
                break
            shard = _scan(plain_shard(Path(path), cache), left)
            if len(shard.starts):
                shards.append(shard)
            left = left - len(shard.starts) if left is not None else None
        if not shards:
            raise ValueError("no samples found")
        return ShardDataset(shards, buffer_mb << 20)

    def __len__(self) -> int:
        return len(self.head)

    @property
    def relative_winner(self) -> np.ndarray:
        return relative_winner(self.head["winner"], self.head["seat"], self.num_players)

    def split(self, val_fraction: float, seed: int = 0) -> Tuple[np.ndarray, np.ndarray]:
        """Rows for training and validation. A game id lands on one side in every shard that uses it."""
        games = np.unique(self.game)
        if len(games) < 2:
            raise ValueError("the dataset needs at least two games")
        score = _hash(games, seed)
        held = score < val_fraction
        if not held.any():
            held[score.argmin()] = True
        if held.all():
            held[score.argmax()] = False
        val = np.isin(self.game, games[held])
        return np.flatnonzero(~val), np.flatnonzero(val)

    def load(self, rows: np.ndarray) -> Rows:
        """Reads the given ascending rows. Neighbours in the file are read together."""
        head = self.head[rows]
        sizes = self.sizes[rows]
        ends = np.cumsum(sizes)
        raw = np.empty(int(ends[-1]), np.uint8)
        at = ends - sizes
        shard = np.searchsorted(self.first, rows, "right") - 1
        starts = self.starts[rows]
        breaks = np.flatnonzero((starts[1:] != starts[:-1] + sizes[:-1]) | (shard[1:] != shard[:-1])) + 1
        view = memoryview(raw)
        handle, opened = None, -1
        try:
            for lo, hi in zip([0, *breaks], [*breaks, len(rows)]):
                if shard[lo] != opened:
                    if handle:
                        handle.close()
                    opened = shard[lo]
                    handle = open(self.shards[opened].path, "rb", buffering=0)
                handle.seek(int(starts[lo]))
                part = view[int(at[lo]):int(ends[hi - 1])]
                while len(part):
                    got = handle.readinto(part)
                    if not got:
                        raise ValueError(f"{self.shards[opened].path} shrank while it was being read")
                    part = part[got:]
        finally:
            if handle:
                handle.close()
        return self._parse(raw, at, rows, head)

    def _parse(self, raw: np.ndarray, at: np.ndarray, rows: np.ndarray, head: np.ndarray) -> Rows:
        counts = head["num_actions"].astype(np.int64)
        offsets = np.concatenate([[0], np.cumsum(counts)])
        owner = np.repeat(np.arange(len(rows)), counts)
        within = np.arange(offsets[-1]) - offsets[owner]
        section = at + _FIXED
        acts = _windows(raw, section[owner] + within * _ACT_BYTES, _ACT_BYTES, "<f2")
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
        _, first, group = np.unique(owner * 65536 + search["twin"], return_index=True, return_inverse=True)
        winner = relative_winner(head["winner"], head["seat"], self.num_players)
        return Rows(
            index=rows, obs=_windows(raw, at + v2.RECORD.itemsize, _OBS_BYTES, "<f2"), offsets=offsets,
            chosen=head["chosen"].astype(np.int64), winner=winner, explored=(head["flags"] & v2.EXPLORED) != 0,
            root=head["root_value"][:, :self.num_players].copy(), belief=head["belief"].astype(np.int64),
            belief_mask=head["belief_mask"].astype(np.int64), acts=acts, codes=codes, q=q, se=se,
            worlds=search["worlds"].astype(np.int32), twin=(first[group.reshape(-1)] - offsets[owner]).astype(np.int32),
            prior=prior)

    def plan(self, rows: np.ndarray, batch_size: int, seed: Optional[Tuple[int, ...]] = None) -> "Plan":
        """Splits rows into buffers and batches, shuffled if a seed is given."""
        blocks = np.split(rows, range(_BLOCK_ROWS, len(rows), _BLOCK_ROWS))
        if seed is not None:
            order = np.random.default_rng(seed).permutation(len(blocks))
            blocks = [blocks[i] for i in order]
        sizes = np.array([self.sizes[b].sum() for b in blocks])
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

    def batches(self, device: torch.device, skip: int = 0) -> Iterator[BatchV2]:
        """Yields the batches after the first `skip`, loading one buffer ahead."""
        todo: List[Tuple[int, int]] = []
        for i, buffer in enumerate(self.buffers):
            n = self._batches_in(buffer)
            if skip < n:
                todo.append((i, skip))
            skip = max(0, skip - n)
        with ThreadPoolExecutor(1) as pool:
            ahead = pool.submit(self.data.load, self.buffers[todo[0][0]]) if todo else None
            for turn, (i, done) in enumerate(todo):
                rows = ahead.result().to(device)
                following = turn + 1 < len(todo)
                ahead = pool.submit(self.data.load, self.buffers[todo[turn + 1][0]]) if following else None
                order = np.arange(len(rows))
                if self.seed is not None:
                    order = np.random.default_rng((*self.seed, i)).permutation(len(rows))
                for pick in np.array_split(order, self._batches_in(self.buffers[i]))[done:]:
                    yield make_batch(rows, torch.from_numpy(pick).to(device))


def peak_ram_gb() -> Optional[float]:
    try:
        import resource
    except ImportError:
        return None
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


def write_shard(path: Path, ruleset: str, num_players: int, records: Sequence[bytes]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    header = v2.SHARD_HEADER.pack(v2.SHARD_MAGIC, v2.VERSION, RULESETS.index(ruleset), num_players, OBS_DIM, ACT_DIM,
                                  BELIEF_DIM, 0, len(records))
    path.write_bytes(header + b"".join(records))
    return path


def write_synthetic(path: Path, ruleset: str = "no_mercy", num_players: int = 2, games: int = 120,
                    seed: int = 7) -> Path:
    """Random states where the best action, the winner and the beliefs can be learned from the inputs."""
    rng = np.random.default_rng(seed)
    records = []
    for game in range(games):
        winner = int(rng.integers(num_players)) if rng.random() > 0.05 else -1
        for turn in range(1, int(rng.integers(6, 20))):
            seat = (turn - 1) % num_players
            n = int(rng.integers(2, 14))
            obs = rng.random(OBS_DIM)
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
    return write_shard(path, ruleset, num_players, records)
