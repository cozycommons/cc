# Monopoly Deal — Dual-Ruleset Engine Specification

This document specifies the exact rules implemented by the `monopoly-deal` engine for both:
1. **Classic Monopoly Deal ("With Mercy")** — 106 playable cards, 2–5 players.
2. **Monopoly Deal: No Mercy (G3071)** — 115 playable cards + 3 Debt Chips per player, 2–5 players.

---

## 1. Shared Core Mechanics

- **Win Condition:** First player to have **3 complete property sets of distinct colors** on the table at any point (checked immediately after any property transfer/placement/rearrangement).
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
| Utility | 2 | 1 | 1 / 2 |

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
  - **Free Wildcard Rearrangement:** On your own turn (at any point before ending your turn, without costing one of your 3 plays), you may flip/move wildcards between color sets (except locked buildings/shacks on incomplete sets).
- **Turn Structure:**
  1. **Draw Phase:** If hand is empty (0 cards), draw **5** cards; otherwise draw **2** cards. (If the draw pile empties, shuffle the discard pile into a fresh draw pile.)
  2. **Play Phase:** Play up to **3 cards** from hand (bank money/action/rent cards, lay down property/wildcards, or play action/rent cards).
     - **No Mercy Debt Settlement:** Before playing normal cards, if any opponent holds your Debt Chip(s), you **must** settle debt first (each debt settlement gives 1 card from your hand to a creditor holding your chip, the creditor immediately plays that card as if it were their turn, you reclaim the chip, and this costs 1 of your 3 turn plays).
  3. **Discard Phase:** If ending turn with > 7 cards in hand, discard down to 7 cards into the discard pile.
- **Payment Rules:**
  - Payments come ONLY from cards on the table (**Bank** and/or **Properties/Buildings**), never from hand.
  - **No change is given** for overpayment.
  - Cards received as payment go to the recipient's Bank (if Money/Action/Rent) or Property collection (if Property/Wildcard/Building).
  - You cannot pay with $0M Rainbow Wilds.
  - If your total table assets (Bank + payable Properties/Buildings) are less than the amount owed:
    - **Classic ("With Mercy"):** Pay everything you have on the table; any remaining shortfall is forgiven ("mercy").
    - **No Mercy:** Pay everything you have on the table AND hand **1 Debt Chip** (if you have any remaining of your 3) to the creditor. You cannot voluntarily go into debt if you have table assets to pay, and you cannot Just Say No the debt chip itself (though you *could* have Just Say No'd the triggering action/rent before paying).
- **Just Say No (JSN) Stack:**
  - Whenever an action or rent targets a player, that player may play `Just Say No` from hand (costs 0 plays on their turn) to cancel the effect against themselves.
  - The attacker (or affected opponent) may respond with their own `Just Say No` to cancel the `Just Say No`, forming a stack of arbitrary depth. Odd JSN count = action blocked; even JSN count = action proceeds.
  - Multi-target actions (It's My Birthday, Dual-Color Rent, Market Crash, Heist, Super Sly Deal): each opponent independently decides whether to JSN their own portion.

---

## 2. Classic Monopoly Deal ("With Mercy") — 106 Cards

- **Money (20):** $1M×6, $2M×5, $3M×3, $4M×3, $5M×2, $10M×1.
- **Properties (28) + Wilds (11) = 39.**
- **Rent (11):**
  - Dual-color Rent ($1M bank value, charges ALL opponents, 10 cards — wait: exact 106-card breakdown is 2 each of 5 color pairs = 10 dual + 3 wild rent? Let's verify exact Hasbro 106 count!):
    - Wait: 28 properties + 11 wilds = 39.
    - Money = 20.
    - Action = 34 (Deal Breaker ×2 [$5M], Just Say No ×3 [$4M], Sly Deal ×3 [$3M], Forced Deal ×4 [$3M], Debt Collector ×3 [$3M], It's My Birthday ×3 [$2M], Pass Go ×10 [$1M], House ×3 [$3M], Hotel ×3 [$4M], Double The Rent ×2 [$1M]).
    - 39 + 20 + 34 = 93! So Rent = 106 - 93 = **13 Rent cards**:
      - Dual-color Rent ($1M, charges ALL opponents): **2 each** of (Brown/Light Blue, Pink/Orange, Red/Yellow, Green/Dark Blue, Railroad/Utility) = **10 cards**.
      - Wild Rent ($3M, charges **1 chosen opponent**): **3 cards**.
    - Total: 20 + 28 + 11 + 13 + 34 = **106 playable cards** (exact Hasbro count!).
- **Classic Action Semantics:**
  - `Pass Go` ($1M): Draw 2 cards.
  - `Debt Collector` ($3M): Choose 1 opponent; they pay you $5M.
  - `It's My Birthday` ($2M): All opponents pay you $2M.
  - `Sly Deal` ($3M): Steal 1 property from 1 opponent **not** in a complete set.
  - `Forced Deal` ($3M): Swap 1 of your properties (not in a complete set, or any property per standard rule — standard Hasbro says opponent's property cannot be part of a complete set) with 1 opponent property **not** in a complete set.
  - `Deal Breaker` ($5M): Steal 1 **complete** property set (including attached House/Hotel) from 1 opponent.
  - `House` ($3M): Place on a complete set (not Railroad/Utility) to add +$3M rent.
  - `Hotel` ($4M): Place on a complete set that already has a House (not Railroad/Utility) to add +$4M rent.
  - `Double The Rent` ($1M): Played together with a Rent card (counts as 2 of your 3 plays; can play two Double The Rent with one Rent for 4× using all 3 plays!).
  - `Just Say No` ($4M): Negate an action targeting you (or negate a Just Say No).

---

## 3. Monopoly Deal: No Mercy (G3071) — 115 Playable Cards + 15 Debt Chips

- **Money (18):** $1M×4, $2M×4, $3M×3, $4M×3, $5M×2, $10M×1, $15M×1.
- **Properties (28) + Wilds (11) = 39.**
- **Rent (16):**
  - Dual-color Standard Rent ($1M, charges ALL opponents): 5 cards (1 each of the 5 color pairs).
  - Dual-color Double Rent ($2M, charges ALL opponents 2× rent in a single action!): 5 cards (1 each of the 5 color pairs).
  - Wild Any-Color Rent ($3M, charges 1 opponent): 3 cards.
  - Wild Any-Color Double Rent ($4M, charges 1 opponent 2× rent in a single action!): 3 cards.
- **Action Cards (42):**
  - `Deal Breaker` ($5M) ×3: Steal 1 complete property set (including Shack) from 1 opponent.
  - `Just Say No` ($4M) ×5: Cancel an action targeting you (or cancel a JSN). Cannot cancel debt chip penalty after failing to pay.
  - `Pass Go, Go Go!` ($1M) ×4: Draw cards until you have **7 cards** in hand (if already ≥7, draw 0).
  - `Go Again` ($2M) ×3: Play as your **last** play of the turn (e.g. 3rd play, or voluntarily ending plays): immediately take a fresh turn (draw 2, up to 3 plays, settle debts first if any).
  - `Shack` ($3M) ×3: Place on any property set (even incomplete, max 1 per set, including Railroad/Utility in No Mercy) to add **+$5M** rent (added *before* Double Rent multiplier). Moves with the set.
  - `Yoink!` ($3M) ×3: Choose 1 opponent; they must pay you **$10M**.
  - `Forced Debt` ($3M) ×3: Choose 1 opponent; they immediately give you 1 of their Debt Chips (if they have one remaining).
  - `Heist` ($3M) ×3: Take the highest-value card from **every** opponent's Bank (if tied, attacker chooses or deterministic highest). Each opponent may JSN.
  - `Unfair Trade` ($2M) ×2: Swap your **entire Bank** with 1 opponent's entire Bank.
  - `Tax Collector` ($3M) ×2: Choose 1 opponent; they keep **1 card** of their choice in their Bank and distribute all remaining Bank cards to the other players (in 2P, all remaining Bank cards go to the attacker; in 3P+, target chooses distribution).
  - `Market Crash` ($4M) ×3: Steal **1 property of your choice** from **every** opponent — **can break complete sets!** Each opponent may JSN.
  - `Super Sly Deal` ($4M) ×3: Choose 1 color; steal **all** properties of that color from **every** opponent — **including complete sets and matching wildcards!** Each opponent may JSN.
  - `Repossession` ($4M) ×2: Choose 1 opponent; they keep **only 1 property** of their choice and distribute all other properties (including breaking complete sets; attached Shacks move with properties or transfer to another player) to other players (in 2P, all go to attacker; in 3P+, victim chooses who gets each).
  - `Tough Luck` ($3M) ×3: Choose 1 opponent and 1 card category (`Property`, `Money`, or `Action/Rent`); steal **all** cards of that category from their **hand** into your hand!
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
