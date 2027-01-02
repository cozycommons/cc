# Cozy Mahjong rules specification

Hong Kong (Cantonese) Mahjong, 廣東麻雀 / 香港舊章, for four players. This file is the contract the engine
tests are written against. Where published tables disagree, it names the choice made and why.

Sources: the Wikipedia pages on [Hong Kong mahjong scoring rules](https://en.wikipedia.org/wiki/Hong_Kong_mahjong_scoring_rules),
[香港麻雀](https://zh.wikipedia.org/wiki/香港麻雀) and
[香港蔴雀食糊牌型](https://zh-yue.wikipedia.org/wiki/香港蔴雀食糊牌型), and two Hong Kong press guides
([HK01](https://www.hk01.com/食玩買/859107/), [Sing Tao Headline](https://www.stheadline.com/lifetips/3315165/)).

## 1. Tiles

| Codes | Tiles | Copies |
|---|---|---|
| 0-8 | 1-9 Characters 萬 (maan6) | 4 each |
| 9-17 | 1-9 Dots 筒 (tung4) | 4 each |
| 18-26 | 1-9 Bamboo 索 (sok3) | 4 each |
| 27-30 | Winds 東南西北 (dung1 naam4 sai1 bak1) | 4 each |
| 31-33 | Dragons 中發白 (zung1 faat3 baak6) | 4 each |
| 34-37 | Seasons 春夏秋冬, numbered 1-4 | 1 each |
| 38-41 | Flowers 梅蘭菊竹, numbered 1-4 | 1 each |

Modes with flowers use 144 tiles. No-flowers modes (無花) use the first 136.

## 2. Presets and options

| Option | Classic 舊章 | Casual 雞糊 | Allowed values |
|---|---|---|---|
| `min_faan` | 3 | 0 | 0, 1, 3 |
| `max_faan` (爆棚) | 10 | 10 | 8, 10, 13 |
| `flowers` | on | on | on, off |
| `seven_pairs` 七對子 | off | on | on, off |
| `multi_win` | on | on | on (一炮多響), off (截糊) |
| Scoring | section 6 | section 7 | fixed by preset |
| `length` | 4 | 4 | 1 (one hand), 4 (East round), 16 (full game) |

Seven Pairs is off in Classic because the Cantonese list says the standard set has none.

## 3. Deal and turn order

1. Seat winds run East, South, West, North in turn order. East is the dealer 莊家.
2. Each player takes 13 tiles, the dealer 14. Starting with the dealer, each player in turn exposes every flower
   and draws replacements until the hand holds none.
3. Normal draws come from the front of the wall. Flower and kong replacements come from the back.
4. Hong Kong play has no reserved dead wall: the hand is played to the last tile.
5. On a turn the player draws, replaces flowers, and then wins 自摸, declares a kong, or discards.
6. After a discard the other three may claim it (section 4). If nobody does, the next player draws.
7. If the next player must draw and the wall is empty, the hand is a draw 流局. Nobody pays for it. So the last
   discard can be won, but not claimed for a pong, kong or chow.

A drawn flower is exposed at once, and in Casual pays its bonus at once. The eighth flower wins on the spot. If there
is nothing left to replace a flower, the hand is a draw, unless the player holds seven: then they win 花糊.

## 4. Claims

Priority: win 食糊 > kong 槓 or pong 碰 > chow 上.

- Chow is only open to the player after the discarder.
- Pong and kong never conflict: only four copies exist.
- Players choose without seeing what the others chose. The engine then resolves them together.
- With `multi_win` on, every player who claims the win is paid. With it off, the first in turn order after the
  discarder wins alone.
- After a pong or chow the player discards and may not declare a kong or win until a later draw. Any tile may be
  discarded, including the one just claimed.
- After a discard claimed for an exposed kong, the player draws a replacement and carries on with the turn.

**Kongs.** Concealed 暗槓 (four in hand), exposed 明槓 (three in hand plus a discard), added 加槓 (the fourth tile
onto an exposed pong). An added kong may use any matching tile in hand, not just the one drawn. Kongs need a tile left
in the wall for the replacement. Without one they are illegal. A concealed kong lies face down and stays hidden from the
others until the hand ends, except from a player who can rob it.

**Robbing the kong 搶槓.** An added kong may be won by another player as if the tile were discarded. The kong then
does not happen, the meld stays a pong, and the kong's owner pays as the discarder. With `multi_win` on, several
players may rob it. A concealed kong can be robbed only by Thirteen Orphans.

**Passed wins 過水.** A player who declines a legal win on another player's tile may not win on any other player's tile
until their own next draw or claim. Self-draw is never blocked. There is no Japanese furiten rule.

**Minimum faan.** A complete hand below `min_faan` is not a legal win, so the engine never offers it. That makes the
false win 詐糊 impossible.

## 5. Faan 番

A hand is worth `min(max_faan, max(best sum of patterns, best limit hand))` over every way to read it.

| Id | Chinese | Jyutping | English | Faan |
|---|---|---|---|---|
| `chicken` | 雞糊 | gai1 wu2 | Chicken hand | 0 |
| `all_chows` | 平糊 | ping4 wu2 | All chows, any pair | 1 |
| `self_draw` | 自摸 | zi6 mo1 | Self-draw | 1 |
| `concealed` | 門前清 | mun4 cin4 cing1 | No exposed melds. Concealed kongs are fine, and so is winning on a discard | 1 |
| `dragon_pung` | 番子 (中發白) | faan1 zi2 | Each pong or kong of dragons | 1 each |
| `seat_wind` | 門風 | mun4 fung1 | Pong or kong of your seat wind | 1 |
| `round_wind` | 圈風 | hyun1 fung1 | Pong or kong of the prevailing wind | 1 |
| `mixed_terminals` | 花么九 | faa1 jiu1 gau2 | Only 1s, 9s and honors, both kinds present, on top of All Pungs or Seven Pairs | 1 |
| `all_pungs` | 對對糊 | deoi3 deoi3 wu2 | Four pongs or kongs | 3 |
| `mixed_suit` | 混一色 | wan6 jat1 sik1 | One suit plus honors | 3 |
| `seven_pairs` | 七對子 | cat1 deoi3 zi2 | Seven different pairs (option). `concealed` is not added | 4 |
| `small_dragons` | 小三元 | siu2 saam1 jyun4 | Two dragon pongs and a dragon pair. Includes both pongs | 5 |
| `small_winds` | 小四喜 | siu2 sei3 hei2 | Three wind pongs and a wind pair | 6 |
| `pure_suit` | 清一色 | cing1 jat1 sik1 | One suit only | 7 |
| `big_dragons` | 大三元 | daai6 saam1 jyun4 | Three dragon pongs. Includes all three | 8 |
| `rob_kong` | 搶槓 | coeng2 gong3 | Won on another player's added kong | 1 |
| `kong_draw` | 槓上開花 | gong3 soeng6 hoi1 faa1 | Self-draw on a kong replacement, plus the 1 for self-draw | 1 |
| `last_tile` | 海底撈月 | hoi2 dai2 laau4 jyut6 | Won on the last wall tile, or on the discard after it | 1 |

**Limit hands 例牌** score alone: nothing is added to them. A hand whose ordinary patterns add up to more keeps the sum.

| Id | Chinese | Jyutping | English | Faan |
|---|---|---|---|---|
| `all_honors` | 字一色 | zi6 jat1 sik1 | All honors, seven honor pairs included | 10 |
| `all_terminals` | 清么九 | cing1 jiu1 gau2 | Only 1s and 9s | 10 |
| `concealed_pungs` | 坎坎糊 | ham2 ham2 wu2 | Four concealed pongs or kongs, completed by self-draw or on the pair | 10 |
| `nine_gates` | 九子連環 | gau2 zi2 lin4 waan4 | Concealed 1112345678999 in one suit plus any tile of it | 10 |
| `big_winds` | 大四喜 | daai6 sei3 hei2 | Four wind pongs | 13 |
| `thirteen_orphans` | 十三么 | sap6 saam1 jiu1 | One of each terminal and honor, and a pair of one | 13 |
| `all_kongs` | 十八羅漢 | sap6 baat3 lo4 hon3 | Four kongs | 13 |
| `heavenly` | 天糊 | tin1 wu2 | Dealer wins on the opening 14 tiles | 13 |
| `earthly` | 地糊 | dei6 wu2 | Another player wins on the dealer's first discard | 13 |
| `double_kong` | 槓上槓自摸 | gong3 soeng6 gong3 zi6 mo1 | Self-draw after two or more kongs in one turn | 8 |

**Bonus tiles** (flower modes, Classic scoring only):

| Id | Chinese | Jyutping | When | Faan |
|---|---|---|---|---|
| `no_flowers` | 無花 | mou4 faa1 | No bonus tile at the win | 1 |
| `own_flower` | 正花 | zing3 faa1 | Each tile with your seat number: East 1, South 2, West 3, North 4 | 1 each |
| `flower_set` | 一台花 | jat1 toi4 faa1 | All four seasons, or all four flowers. Replaces that set's own-seat faan | 2 each |
| `seven_flowers` | 花糊 | faa1 wu2 | Optional win with seven bonus tiles, on any of your turns after drawing | 3, self-draw included |
| `eight_flowers` | 大花糊 | daai6 faa1 wu2 | Immediate win with all eight | 8, self-draw included |

Flower faan count toward the minimum. In no-flowers modes none of these apply, including `no_flowers`.
The two flower wins also exist in Casual. They are paid like a self-draw and ignore the faan minimum.

**Edge cases**

- `kong_draw` and `last_tile` add up when the replacement is the last tile of the wall.
- Winning on a flower's replacement is not `kong_draw`. A flower drawn as a kong's replacement keeps the chain going.
- Opening flower replacements keep `heavenly` and `earthly` alive. A concealed kong by the dealer ends both.
- A concealed pong completed by a discard is not concealed for `concealed_pungs`, but the hand still counts as
  `concealed`.

**Choices where sources differ**

| Question | Choice | Reason |
|---|---|---|
| Small Four Winds | 6, and All Pungs, Mixed Suit, seat and prevailing winds add to it | The English table. The Cantonese page makes it a 10 faan limit hand, which these sums usually reach |
| Eight flowers | 8 | The Cantonese page gives 4 to 8, the English one 13 |
| Limit hands plus anything else | No | The English table says so outright |
| Last tile on a discard | Counts | The English table. The Cantonese wording is unclear |
| Human hand 人糊 | Not used | Only one source lists it |
| Default cap | 10 | The Hong Kong Mahjong Association cap |

## 6. Classic payment (半辣上)

| Faan | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Discarder pays 出銃 | 1 | 2 | 4 | 8 | 16 | 24 | 32 | 48 | 64 | 96 | 128 | 192 | 256 | 384 |
| Self-draw, each of three pays | - | 1 | 2 | 4 | 8 | 12 | 16 | 24 | 32 | 48 | 64 | 96 | 128 | 192 |

- On a discard the discarder pays everything (全銃). The other two pay nothing.
- The dealer neither pays nor receives double. No source for this table adds that.
- **Liability 包.** One player pays all three shares of a self-draw when:
  - their discard gave the winner a fourth **exposed** meld (十二張落地). This covers every later self-draw of that hand.
  - their discard gave the winner the third dragon pong or kong (大三元) or the fourth wind pong or kong (大四喜), counting
    exposed melds only, and the winning hand is that hand.
  - their discard gave the winner an exposed kong, and the win comes on its replacement tile (大明槓包自摸). A further kong
    of the winner's own ends this.

  The fourth meld comes first if two of these apply. Concealed kongs never count: they lie face down, so nobody could
  have known. Liability never applies to wins on a discard or to flower wins.

## 7. Casual payment (play to win)

These are house rules for this game, built around fast, social play. They are not a published table.

- Any complete hand wins, including 雞糊 at 0 faan. Flower faan are not counted, because flowers pay chips at once.
- Win value `V = 4 + 2 x faan` chips. A capped hand (爆棚) doubles it.
- Self-draw 自摸: each of the three pays `V`, for `3V`. On a discard 出銃: the discarder alone pays `2V`.
- Liability 包 does not apply.

Instant bonuses are paid the moment they happen and kept however the hand ends:

| Event | Paid by | Chips each |
|---|---|---|
| 正花, a flower with your seat number | all three | 2 |
| 爛花, any other flower | all three | 1 |
| 一台花, the tile completing a set of four | all three | 4 extra |
| 暗槓, concealed kong | all three | 2 |
| 加槓, added kong, once it can no longer be robbed | all three | 1 |
| 明槓, exposed kong | the discarder | 3 |

Payments always sum to zero. Scores may go below zero.

## 8. Dealer and match

- The dealer keeps the deal (連莊) after winning or after a draw. Otherwise it passes to the next player (過莊).
- With several winners, the dealer stays if they are one of them.
- When the deal has passed all the way round, the prevailing wind 圈風 advances: East, South, West, North.
- `length` 1 is exactly one hand. 4 and 16 count passes of the deal. To keep a match finite, a dealer repeats at most
  8 times. After the ninth hand in a row the deal passes whatever happened.
- Highest score wins the match. Ties share the place.

## 9. Terms shown in the game

| Chinese | Jyutping | English |
|---|---|---|
| 上 | soeng5 | Chow |
| 碰 | pung3 | Pong |
| 槓 | gong3 | Kong |
| 花 | faa1 | Flower |
| 食糊 | sik6 wu2 | Win |
| 自摸 | zi6 mo1 | Self-draw |
| 出銃 | ceot1 cung1 | Dealt into a win |
| 叫糊 (also 聽牌) | giu3 wu2 | Ready, one tile away |
| 過 | gwo3 | Pass |
| 爆棚 | baau3 paang4 | Limit |
| 流局 | lau4 guk6 | Drawn hand |
| 連莊 | lin4 zong1 | Dealer repeats |
| 向聽 | | Steps from ready (shanten) |
| 進張 | zeon3 zoeng1 | Tiles that improve the hand (ukeire) |
