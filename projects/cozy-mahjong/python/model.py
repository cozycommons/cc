"""The network of src/net.rs. Suits share their weights and never mix, so suit names cannot matter."""

import torch
import torch.nn.functional as F
from torch import nn

from data import GLOBALS, KINDS, PLANES

HIDDEN = 128


class Tiles(nn.Module):
    """One convolution along each suit, and a plain layer for honors."""

    def __init__(self, inputs, outputs):
        super().__init__()
        self.suits = nn.Conv1d(inputs, outputs, 3, padding=1)
        self.honors = nn.Conv1d(inputs, outputs, 1)

    def forward(self, x):
        b, c, _ = x.shape
        suits = x[:, :, :27].reshape(b, c, 3, 9).transpose(1, 2).reshape(3 * b, c, 9)
        suits = self.suits(suits).reshape(b, 3, -1, 9).transpose(1, 2).reshape(b, -1, 27)
        return torch.cat([suits, self.honors(x[:, :, 27:])], 2)


def pool(x):
    return torch.cat([x.mean(2), x.amax(2)], 1)


class Block(nn.Module):
    def __init__(self, width):
        super().__init__()
        self.first = Tiles(width, width)
        self.context = nn.Linear(2 * width, width)
        self.second = Tiles(width, width)
        # Each block starts as the identity, which keeps training stable without normalization layers.
        for layer in (self.second.suits, self.second.honors):
            nn.init.zeros_(layer.weight)
            nn.init.zeros_(layer.bias)

    def forward(self, x):
        active = F.relu(x)
        inner = F.relu(self.first(active) + self.context(pool(active))[:, :, None])
        return x + self.second(inner)


class Net(nn.Module):
    def __init__(self, width=96, depth=6):
        super().__init__()
        self.width, self.depth = width, depth
        self.stem = Tiles(PLANES, width)
        self.table = nn.Linear(GLOBALS, width)
        self.blocks = nn.ModuleList(Block(width) for _ in range(depth))
        self.per_suit_tile = nn.Conv1d(width, 3, 1)
        self.per_honor = nn.Conv1d(width, 3, 1)
        self.hidden = nn.Linear(2 * width, HIDDEN)
        self.extras = nn.Linear(HIDDEN, 9 + 6)
        # The policy corrects the planner, so it starts out agreeing with it.
        for layer in (self.per_suit_tile, self.per_honor, self.extras):
            nn.init.zeros_(layer.weight)
            nn.init.zeros_(layer.bias)

    def forward(self, planes, table):
        """Bytes in. Out come 111 corrections to the planner, then win, deal-in, chips and three ready scores."""
        x = self.stem(planes.float() / 255) + self.table(table.float() / 255)[:, :, None]
        for block in self.blocks:
            x = block(x)
        x = F.relu(x)
        tiles = torch.cat([self.per_suit_tile(x[:, :, :27]), self.per_honor(x[:, :, 27:])], 2)
        extras = self.extras(F.relu(self.hidden(pool(x))))
        return torch.cat([tiles.flatten(1), extras], 1)

    def layers(self):
        """Every layer in file order."""
        yield from (self.stem.suits, self.stem.honors, self.table)
        for b in self.blocks:
            yield from (b.first.suits, b.first.honors, b.context, b.second.suits, b.second.honors)
        yield from (self.per_suit_tile, self.per_honor, self.hidden, self.extras)


assert KINDS == 34
