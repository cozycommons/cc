"""Writes a checkpoint as the int8 file that src/net.rs reads, plus recorded cases for `mj-arena parity`.

python export_weights.py run/best.pt out/model.mjnn --cases out/cases.bin --data val.mjds
"""

import argparse
import struct

import numpy as np
import torch

from data import GLOBALS, PLANES, load, planes
from model import Net


def quantize(net):
    """Rounds every weight to 255 steps per output row, in place, and returns the file."""
    out = [b"MJNN0001", struct.pack("<4I", PLANES, GLOBALS, net.width, net.depth)]
    with torch.no_grad():
        for layer in net.layers():
            w = layer.weight
            scale = (w.flatten(1).abs().amax(1) / 127).clamp(min=1e-12)
            shape = (-1,) + (1,) * (w.dim() - 1)
            small = (w / scale.view(shape)).round().clamp(-127, 127)
            layer.weight.copy_(small * scale.view(shape))
            # Rust wants input first. A convolution's inputs are ordered by offset, then channel.
            by_input = small.permute(2, 1, 0) if w.dim() == 3 else small.permute(1, 0)
            out += [scale.cpu().numpy().astype("<f4").tobytes(), by_input.cpu().numpy().astype("i1").tobytes(), layer.bias.cpu().numpy().astype("<f4").tobytes()]
    return b"".join(out)


def checkpoint(path):
    saved = torch.load(path, map_location="cpu", weights_only=True)
    net = Net(saved["width"], saved["depth"])
    net.load_state_dict(saved["ema"])
    return net.eval()


def main():
    a = argparse.ArgumentParser()
    a.add_argument("checkpoint")
    a.add_argument("out")
    a.add_argument("--cases")
    a.add_argument("--data")
    a = a.parse_args()
    net = checkpoint(a.checkpoint)
    with open(a.out, "wb") as f:
        f.write(quantize(net))
    if a.cases:
        d = load([a.data], "cpu")
        pick = torch.linspace(0, len(d["seed"]) - 1, 256).long()
        pictures, table = planes({k: v[pick] for k, v in d.items()}), d["globals"][pick]
        with torch.no_grad():
            want = net(pictures, table).numpy().astype("<f4")
        with open(a.cases, "wb") as f:
            for p, g, w in zip(pictures.numpy(), table.numpy(), want):
                f.write(p.tobytes() + g.tobytes() + w.tobytes())
    print(f"{a.out}: {np.round(len(open(a.out, 'rb').read()) / 1e6, 2)} MB")


if __name__ == "__main__":
    main()
