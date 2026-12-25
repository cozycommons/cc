# Monopoly Deal — Dual-Ruleset Engine Specification

This document specifies the exact rules implemented by the `monopoly-deal` engine for both:
1. **Classic Monopoly Deal ("With Mercy")** — 106 playable cards, 2–5 players.
2. **Monopoly Deal: No Mercy (G3071)** — 115 playable cards + 3 Debt Chips per player, 2–5 players.

---

## 1. Shared Core Mechanics

- **Win Condition:** First player to have **3 complete property sets of distinct colors** on the table. The game ends the moment anyone has them, on any player's turn.
- **Extra cards:** A set never holds more than its set size. Extra cards of that color form a second, separate set: Sly Deal and Forced Deal can take them, and Deal Breaker leaves them behind.
- **Color Groups (10 colors, 28 standard property cards):**

| Color | Set Size | Property Value ($M) | Rent Scale (1 / 2 / 3 / 4 cards) |
| --- | --- | --- | --- |
| Brown | 2 | 1 | 1 / 2 |
| Light Blue | 3 | 1 | 1 / 2 / 3 |
| Pink | 3 | 2 | 1 / 2 / 4 |
| Orange | 3 | 2 | 1 / 3 / 5 |
| Red | 3 | 3 | 2 / 3 / 6 |
| Yellow | 3 | 3 | 2 / 4 / 6 |
| Green | 3 | 4 | 2 / 4 / 7 |
| Dark Blue | 2 | 4 | 3 / 8 |
| Railroad | 4 | 2 | 1 / 2 / 3 / 4 |
| Utility | 2 | 2 | 1 / 2 |

- **Property Wildcards (11 cards total in both editions):**
  - Dual-color wilds (9 cards):
    - Light Blue / Brown ($1M) ×1
    - Light Blue / Railroad ($4M) ×1
    - Pink / Orange ($2M) ×2
    - Red / Yellow ($3M) ×2
    - Green / Dark Blue ($4M) ×1
    - Green / Railroad ($4M) ×1
    - Railroad / Utility ($2M) ×1
  - Rainbow / Multi-Color Wilds (2 cards, $0M value — cannot be used to pay debts!): ×2
  - **Rule on Rainbow Wilds:** A set consisting *only* of rainbow wilds is not allowed to count as a complete set on its own (must have at least 1 colored property or dual-color wild; if you lose the last colored card in a set leaving only rainbow wilds, the rainbow wilds remain unassigned until paired or moved on your turn).
  - **Free Wildcard Rearrangement:** On your own turn (at any point before ending your turn, without costing one of your 3 plays), you may flip/move wildcards between color sets (except the last property under a Shack). The engine allows 4 rearrangements per turn to keep searches finite; the printed rules have no limit.
- **Turn Structure:**
  1. **Draw Phase:** If hand is empty (0 cards), draw **5** cards; otherwise draw **2** cards. (If the draw pile empties, shuffle the discard pile into a fresh draw pile.)
  2. **Play Phase:** Play up to **3 cards** from hand (bank money/action/rent cards, lay down property/wildcards, or play action/rent cards).
     - **No Mercy Debt Settlement:** Before playing normal cards, if any opponent holds your Debt Chip(s), you **must** settle debt first (each debt settlement gives 1 card from your hand to a creditor holding your chip, the creditor immediately plays that card as if it were their turn, you reclaim the chip, and this costs 1 of your 3 turn plays).
  3. **Discard Phase:** If ending turn with > 7 cards in hand, discard down to 7.
- **Payment Rules:**
  - Payments come ONLY from cards on the table (**Bank** and/or **Properties/Buildings**), never from hand.
  - **No change is given** for overpayment.
  - Cards received as payment go to the recipient's Bank (if Money/Action/Rent) or Property collection (if Property/Wildcard). A House, Hotel or Shack used to pay goes to the recipient's Bank.
  - You cannot pay with $0M Rainbow Wilds.
  - If your total table assets (Bank + payable Properties/Buildings) are less than the amount owed:
    - **Classic ("With Mercy"):** Pay everything you have on the table; any remaining shortfall is forgiven ("mercy").
    - **No Mercy:** Pay everything you have on the table AND hand **1 Debt Chip** (if you have any remaining of your 3) to the creditor. You cannot voluntarily go into debt if you have table assets to pay, and you cannot Just Say No the debt chip itself (though you *could* have Just Say No'd the triggering action/rent before paying).
- **Just Say No (JSN) Stack:**
  - Whenever an action or rent targets a player, that player may play `Just Say No` from hand to cancel the effect against themselves. It is free on someone else's turn. On your own turn it uses one of your 3 plays, so you cannot counter with no plays left.
  - Any other player may cancel a `Just Say No` with their own, forming a stack of arbitrary depth. Odd JSN count = action blocked; even JSN count = action proceeds. The engine asks the attacker or defender first, then goes clockwise.
  - Multi-target actions (It's My Birthday, Dual-Color Rent, Market Crash, Heist, Super Sly Deal): each opponent independently decides whether to JSN their own portion.

---

## 2. Classic Monopoly Deal ("With Mercy") — 106 Cards

- **Money (20):** $1M×6, $2M×5, $3M×3, $4M×3, $5M×2, $10M×1.
- **Properties (28) + Wilds (11) = 39.**
- **Rent (13):**
  - Dual-color Rent ($1M, charges ALL opponents): 2 each of 5 color pairs = 10 cards.
  - Wild Rent ($3M, charges 1 chosen opponent): 3 cards.
- **Action cards (34):** Deal Breaker ×2 [$5M], Just Say No ×3 [$4M], Sly Deal ×3 [$3M], Forced Deal ×3 [$3M], Debt Collector ×3 [$3M], It's My Birthday ×3 [$2M], Pass Go ×10 [$1M], House ×3 [$3M], Hotel ×2 [$4M], Double The Rent ×2 [$1M].
- **Classic Action Semantics:**
  - `Pass Go` ($1M): Draw 2 cards.
  - `Debt Collector` ($3M): Choose 1 opponent; they pay you $5M.
  - `It's My Birthday` ($2M): All opponents pay you $2M.
  - `Sly Deal` ($3M): Steal 1 property from 1 opponent **not** in a complete set.
  - `Forced Deal` ($3M): Swap 1 of your properties with 1 opponent property. Theirs may not be in a complete set; yours may. Same-color swaps are allowed when the cards differ.
  - `Deal Breaker` ($5M): Steal 1 **complete** property set (including attached House/Hotel) from 1 opponent.
  - `House` ($3M): Place on a complete set (not Railroad/Utility) to add +$3M rent.
  - `Hotel` ($4M): Place on a complete set that already has a House (not Railroad/Utility) to add +$4M rent.
  - Buildings are discarded when their set becomes incomplete. During a payment this happens once the whole bill is settled, so they can still be used to pay it.
  - `Double The Rent` ($1M): Played together with a Rent card (counts as 2 of your 3 plays; can play two Double The Rent with one Rent for 4× using all 3 plays!).
  - `Just Say No` ($4M): Negate an action targeting you (or negate a Just Say No).

---

## 3. Monopoly Deal: No Mercy (G3071) — 115 Playable Cards + 15 Debt Chips

- **Money (18):** $1M×4, $2M×4, $3M×3, $4M×3, $5M×2, $10M×1, $15M×1.
- **Properties (28) + Wilds (11) = 39.**
- **Rent (16):**
  - Dual-color Standard Rent ($1M, charges ALL opponents): 5 cards (1 each of the 5 color pairs).
  - Dual-color Double Rent ($1M, charges ALL opponents 2× rent in a single action!): 5 cards (1 each of the 5 color pairs).
  - Any-Color Rent ($3M, charges ALL opponents): 3 cards.
  - Any-Color Double Rent ($3M, charges ALL opponents 2× rent in a single action!): 3 cards.
- **Action Cards (42):**
  - `Deal Breaker` ($3M) ×3: Steal 1 complete property set (including Shack) from 1 opponent.
  - `Just Say No` ($4M) ×5: Cancel an action targeting you (or cancel a JSN). Cannot cancel debt chip penalty after failing to pay.
  - `Pass Go, Go Go!` ($1M) ×4: Draw cards until you have **7 cards** in hand (if already ≥7, draw 0).
  - `Go Again` ($1M) ×3: Play as your **last** play of the turn (e.g. 3rd play, or voluntarily ending plays): immediately take a fresh turn (draw 2, up to 3 plays, settle debts first if any).
  - `Shack` ($3M) ×3: Place on any property set (even incomplete, max 1 per set, including Railroad/Utility in No Mercy) to add **+$5M** rent (added *before* Double Rent multiplier). It cannot be moved, but it can be used to pay ($3M, to the recipient's Bank). If it is on a single property that goes to another player, it goes along (to their Bank if that color already has one). Otherwise it stays with the remaining set.
  - `Yoink!` ($2M) ×3: Choose 1 opponent; they must pay you **$10M**.
  - `Forced Debt` ($2M) ×3: Choose 1 opponent; they immediately give you 1 of their Debt Chips (if they have one remaining).
  - `Heist` ($4M) ×3: Take a card of your choice from **every** opponent's Bank. The engine always takes the highest value. Each opponent may JSN.
  - `Unfair Trade` ($4M) ×2: Swap your **entire Bank** with 1 opponent's entire Bank. You need at least 1 card in your own Bank.
  - `Tax Collector` ($5M) ×2: Choose 1 opponent; they keep **1 card** of their choice in their Bank and distribute all remaining Bank cards to the other players (in 2P, all remaining Bank cards go to the attacker; in 3P+, target chooses distribution).
  - `Market Crash` ($4M) ×3: Steal **1 property of your choice** from **every** opponent — **can break complete sets!** Each opponent may JSN.
  - `Super Sly Deal` ($3M) ×3: Choose 1 color; steal **all** properties of that color from **every** opponent — **including complete sets and matching wildcards!** Each opponent may JSN.
  - `Repossession` ($5M) ×2: Choose 1 opponent; they keep **only 1 property** of their choice and distribute all other properties (including breaking complete sets; a Shack goes with the first property given from its group) to other players (in 2P, all go to attacker; in 3P+, victim chooses who gets each).
  - `Tough Luck` ($5M) ×3: Choose 1 opponent and 1 card category (`Property`, `Money`, or `Action/Rent`); steal **all** cards of that category from their **hand** into your hand!
- **Total Playable Cards:** 18 + 39 + 16 + 42 = **115 playable cards** (+ 5 rules reference cards = 120 box cards).

---

## 4. Imperfect Information & Observation Contract

For RL / ML / IS-MCTS bots, a player's observation at any decision point MUST NEVER leak hidden information:
- **Visible:**
  - Own hand (exact card identities).
  - Own bank, own property sets (including wild orientations and houses/hotels/shacks), own debt chips held & owed.
  - All opponents' banks, property sets, buildings/shacks, debt chips held & owed, and **hand sizes** (not card identities!).
  - Exact discard pile contents (enables perfect card-counting!).
  - Draw pile remaining count, active turn player, plays remaining, pending reaction/payment/debt-settlement context.
- **Hidden:**
  - Opponent hand card identities (except any cards publicly revealed via prior interactions if tracked).
  - Draw pile ordering.

---

## 5. Sources and Open Questions

Checked on December 25, 2026.

- No Mercy: the printed Hasbro G3071 rule sheet and reference card, printed card faces in the [Geeky Hobbies](https://www.geekyhobbies.com/monopoly-deal-no-mercy-rules/) photos, and Hasbro's [how-to-play video](https://www.youtube.com/watch?v=6e-7H_dULok).
- Classic: Hasbro's current [G0351 rule sheet (2024)](https://consumercare.hasbro.com/api/download/G0351_en-in), with action card values from the [B0965 sheet (2014)](https://consumercare.hasbro.com/api/download/B0965_en-hk).

Wild values, including Light Blue/Brown ($1M) and Railroad/Utility ($2M), match the printed 2008 Classic cards photographed by [monopolydealrules.com](https://www.monopolydealrules.com/). No Mercy uses the same 11 wilds; its copies of those two were not seen.

Classic follows the 2024 sheet. The [2008 sheet](https://www.buffalolib.org/sites/default/files/gaming-unplugged/inst/Monopoly%20Deal%20Card%20Game%20Instructions.pdf) differs: you had to wait for your own turn to claim a win, and extra cards went under the draw pile.

Not settled by those sources:

| Question | What the engine does |
| --- | --- |
| Classic any-color Rent in the 2024 edition | Charges one player, as printed on the 2014 card. The 2024 card face was not seen. |
| Shack when one property leaves a larger group | The Shack stays. The sheet only covers single properties and Repossession. |
| Repossession when the kept property is alone under a Shack | The victim keeps the Shack too. |
| Go Again with more than 7 cards in hand | Discard to 7 first, because the card says to end your turn. |
| Classic: does a Just Say No cancel only Double The Rent? | No, it cancels the whole rent. |
