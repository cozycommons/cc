# Strategy guide

How to play Hong Kong Mahjong well, with numbers from self-play. They come from 20,000 hands per mode between four
copies of the Tactical bot (`mj-arena stats --a 3 --rules classic|casual`). Bots do not play like your friends, so trust
the order of the numbers more than the exact values.

## The two modes are different games

| | Classic, 3 faan | Casual, 0 faan |
|---|---|---|
| Hands nobody wins | 15.5% | 0.2% |
| Wins by self-draw | 38% | 26% |
| Winning hands worth the bare minimum | 42% at 3 faan | 69% at 0 or 1 faan |
| Seats that win without any exposed meld | 21% | 16% |
| Seats that win with one or two exposed melds | 16% to 22% | 28% to 33% |

- **Casual is a race.** Take almost any chow or pong that brings you a step closer. Value hardly matters.
- **Classic is a plan.** Before you claim, name the 3 faan you will win with. One exposed meld without a plan is the
  worst place to be: those seats win least.

## Where three faan come from

Share of winning Classic hands that contain each pattern:

| Pattern | Share |
|---|---|
| All Chows 平糊 | 44% |
| Concealed Hand 門前清 | 43% |
| Own flower 正花 | 42% |
| Self-draw 自摸 | 37% |
| No flowers 無花 | 25% |
| Mixed One Suit 混一色 | 24% |
| All Pongs 對對糊 | 15% |
| All One Suit 清一色 | 11% |
| Each dragon pong 番子 | 7% |

Two roads cover most wins:

1. **Concealed chows.** All Chows, a concealed hand and one more faan from a flower, no flowers or a self-draw. Do not
   claim: one chow costs the concealed faan.
2. **One suit and honors.** Mixed One Suit is 3 faan by itself, so you can claim freely. Choose it when one suit and
   your honor pairs make up nine or more tiles.

All Pongs needs pairs. With four or more pairs, pass the chows and wait for pongs.

## Speed: how good is my hand?

Chance to win, by tiles still missing for a hand you are allowed to win with. Early is 60 or more tiles in the wall, late
is under 30.

| Missing | Classic early | middle | late | Casual early | middle | late |
|---|---|---|---|---|---|---|
| 1 (ready 叫糊) | 65% | 52% | 29% | 53% | 40% | 31% |
| 2 | 38% | 25% | 8% | 31% | 16% | 5% |
| 3 | 26% | 12% | 2% | 23% | 7% | 2% |
| 4 | 19% | 6% | under 1% | 19% | 3% | 1% |

- Three or more missing in the middle of a hand means you are mostly playing not to lose.
- Count **live tiles**, not shapes. A 4-5 waits on two kinds, a 4-6 on one, and every copy on the table is gone.
- You need four melds and a pair, so five groups. With six, break the weakest before you need the tile.

## Defense: what is safe?

How often a discard lost the hand:

| Tile | Classic early | middle | late | Casual early | middle | late |
|---|---|---|---|---|---|---|
| Honor, two or more on the table | 0.0% | 0.0% | 0.2% | 0.0% | 0.0% | 0.1% |
| Just discarded by the next player | 0.1% | 0.2% | 0.2% | 0.1% | 0.4% | 0.6% |
| Honor, one on the table | 0.0% | 0.2% | 1.9% | 0.0% | 0.1% | 1.1% |
| 1 or 9 | 0.1% | 0.9% | 2.1% | 0.7% | 3.0% | 4.1% |
| 2 or 8 | 0.2% | 1.3% | 2.4% | 1.3% | 5.4% | 7.1% |
| 3 to 7 | 0.2% | 1.7% | 3.3% | 2.6% | 8.7% | 12.8% |
| Honor, none on the table | 0.1% | 2.1% | **9.7%** | 0.1% | 2.6% | 11.1% |

- **Throw lonely honors early.** An honor nobody has shown is the safest tile of the first turns and the most dangerous
  of the last ones.
- **Keep one safe tile** from the middle of the hand on, such as an honor with two copies out.
- There is no furiten in Hong Kong rules. A player may win on a tile they threw before. Only a pass blocks them, until
  they draw or claim.
- Watch for three exposed melds of one suit, or two exposed dragon pongs. The thrower pays alone in both modes.
- **Liability 包** in Classic: feed the third dragon or a fourth exposed meld, and you may pay for a self-draw too.

## Kongs and flowers

- In Casual a concealed kong pays 6 chips at once, and the smallest win pays 8. Declare it unless the fourth tile holds
  another meld together.
- In Classic a kong pays nothing by itself. Keep the four tiles if they serve as a pong and part of a chow.
- An added kong can be robbed 搶槓. Do not add it late against a player who looks ready.
- An own flower is a faan in Classic. With one, a concealed hand of chows is already worth 3.

## Practice

The puzzles in the game drill these ideas one by one. Game Review compares each of your moves with the best one in
chips, so start with your largest loss, not with every small inaccuracy.
