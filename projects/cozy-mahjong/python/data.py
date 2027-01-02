"""Reads decisions written by `mj-arena export`. The layout matches src/export.rs."""

import numpy as np
import torch

PLANES, KINDS, GLOBALS, ACTIONS, MOST_LEGAL = 48, 34, 64, 111, 24

ROW = np.dtype([
    ("planes", "u1", (PLANES, KINDS)),
    ("globals", "u1", (GLOBALS,)),
    ("legal", "u1", (MOST_LEGAL,)),
    ("values", "<f4", (MOST_LEGAL,)),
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


def load(paths, device):
    """All files as one dict of tensors on the device."""
    rows = np.concatenate([np.fromfile(p, dtype=ROW) for p in paths])
    out = {k: torch.from_numpy(rows[k].copy()).to(device) for k in ("planes", "globals", "legal", "values", "wall", "casual", "chips", "win", "deal_in")}
    bits = np.unpackbits(rows["ready"][:, None], axis=1, bitorder="little")[:, :3]
    out["ready"] = torch.from_numpy(bits.copy()).to(device)
    out["seed"] = torch.from_numpy(rows["seed"].astype(np.int64)).to(device)
    return out


def permute_suits(batch, order):
    """Renames the three suits everywhere at once: tiles, legal moves and, through them, the targets."""
    n = batch["planes"].device
    columns = torch.cat([torch.arange(9, device=n) + 9 * s for s in order] + [torch.arange(27, 34, device=n)])
    # Column i of the new planes is column columns[i] of the old ones, so old tile columns[i] becomes i.
    renamed = torch.empty(256, dtype=torch.long, device=n).copy_(torch.arange(256, device=n))
    for kind in range(3):
        renamed[34 * kind + columns] = 34 * kind + torch.arange(34, device=n)
    out = dict(batch)
    out["planes"] = batch["planes"][:, :, columns]
    out["legal"] = renamed[batch["legal"].long()]
    return out
