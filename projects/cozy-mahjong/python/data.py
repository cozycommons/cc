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


KEEP = ("globals", "legal", "gain", "planned", "wall", "casual", "chips", "win", "deal_in")
SHADES = (13, 14, 16, 17, 19, 21, 22, 24, 26, 27, *range(29, 38))  # planes with values between 0 and 255
FLAGS = tuple(k for k in range(38) if k not in SHADES)  # the other planes in use, kept as single bits


def count(path):
    """Rows in a file. A gzip file ends with its unpacked size."""
    with open(path, "rb") as f:
        if not path.endswith(".gz"):
            return f.seek(0, 2) // ROW.itemsize
        f.seek(-4, 2)
        return int.from_bytes(f.read(4), "little") // ROW.itemsize


def load(paths, device):
    """All files as one dict of tensors on the device, packed. `planes` unpacks the pictures of some rows."""
    import torch

    size, data, at = sum(map(count, paths)), {}, 0
    for path in paths:
        rows = read(path)
        pictures = rows["planes"]
        flags = pictures[:, FLAGS]
        assert not pictures[:, 38:].any() and ((flags == 0) | (flags == 255)).all(), "the planes changed, update SHADES"
        part = {k: rows[k] for k in KEEP}
        part["shades"] = pictures[:, SHADES]
        part["flags"] = np.packbits(flags.reshape(len(rows), -1) > 0, axis=1, bitorder="little")
        part["ready"] = np.unpackbits(rows["ready"][:, None], axis=1, bitorder="little")[:, :3]
        part["seed"] = rows["seed"].astype(np.int64)
        for k, v in part.items():
            v = torch.from_numpy(v.copy())
            if k not in data:
                data[k] = torch.empty((size, *v.shape[1:]), dtype=v.dtype, device=device)
            data[k][at:at + len(rows)] = v.to(device)
        at += len(rows)
    return data


def planes(batch):
    import torch

    flags, shades = batch["flags"], batch["shades"]
    out = torch.zeros((len(flags), PLANES, KINDS), dtype=torch.uint8, device=flags.device)
    bits = flags[:, :, None] >> torch.arange(8, device=flags.device, dtype=torch.uint8) & 1
    out[:, FLAGS] = bits.flatten(1)[:, :len(FLAGS) * KINDS].view(-1, len(FLAGS), KINDS) * 255
    out[:, SHADES] = shades
    return out
