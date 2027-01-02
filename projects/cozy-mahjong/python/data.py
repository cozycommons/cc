"""Reads decisions written by `mj-arena export`. The layout matches src/export.rs."""

import gzip

import numpy as np

PLANES, KINDS, GLOBALS, ACTIONS, MOST_LEGAL = 48, 34, 64, 111, 24

ROW = np.dtype([
    ("planes", "u1", (PLANES, KINDS)),
    ("globals", "u1", (GLOBALS,)),
    ("legal", "u1", (MOST_LEGAL,)),
    ("gain", "<f4", (MOST_LEGAL,)),
    ("error", "<f4", (MOST_LEGAL,)),
    ("planned", "<f4", (MOST_LEGAL,)),
    ("seed", "<u8"),
    ("action", "u1"),
    ("wall", "u1"),
    ("ready", "u1"),
    ("casual", "u1"),
    ("chips", "<f4"),
    ("win", "u1"),
    ("deal_in", "u1"),
    ("spare", "u1", (2,)),
])


def read(path):
    """The rows of one file, which may be compressed with gzip."""
    if path.endswith(".gz"):
        with gzip.open(path) as f:
            return np.frombuffer(f.read(), dtype=ROW)
    return np.fromfile(path, dtype=ROW)


KEEP = ("planes", "globals", "legal", "gain", "error", "planned", "wall", "casual", "chips", "win", "deal_in")


def load(paths, device):
    """All files as one dict of tensors on the device. Goes file by file, so little of it sits in RAM at once."""
    import torch

    parts = []
    for path in paths:
        rows = read(path)
        part = {k: torch.from_numpy(rows[k].copy()).to(device) for k in KEEP}
        bits = np.unpackbits(rows["ready"][:, None], axis=1, bitorder="little")[:, :3]
        part["ready"] = torch.from_numpy(bits.copy()).to(device)
        part["seed"] = torch.from_numpy(rows["seed"].astype(np.int64)).to(device)
        parts.append(part)
    return {k: torch.cat([p.pop(k) for p in parts]) for k in (*KEEP, "ready", "seed")}
