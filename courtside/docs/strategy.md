# Strategy

Owner-approved 2026-11-06 ("lock it in"). Every build follows this contract. It says where a new
signal goes, how it earns weight and which bets Courtside makes over a season.

## Lanes

Ask one question of every signal: **would this make the owner act differently than the number alone
suggests?**

| Answer | Lane | Shape | Examples |
| --- | --- | --- | --- |
| No | **Background** | Sharpens a value silently; no tag, no copy | minutes trend, FA bias, back-to-back rest, foul-trouble minutes |
| Yes | **One visible mark** | A situation handled differently. One tag per row, evidence one tap away | Fragile (fraud watch), Bench risk, Riser |
| A way of playing | **Move shape** | A card in Ways or Trades, never a tag | stream every add, decide tonight for tomorrow, upside flier slot |

A row carries at most one tag. A second signal on the same row waits behind the tap, not beside it.

## Graduation

1. Every new signal starts as a visible, unproven tag.
2. It is scored prospectively on what happened after the freeze, against unflagged players frozen the
   same days (the [fraud watch scorecard](fraud-watch.md#prospective-scoring) is the template).
3. It enters values autopilot acts on only after it beats its baseline, and only the owner promotes it.
   Nothing auto-promotes; a scorecard that passes is evidence for the owner, not a switch.
4. **LLM-derived signals** (owner 2026-11-22: "I want to leverage LLMs heavily in this process. But statistical
   edge is always a component and bring it back into the core model", then "Auto, with a tripwire"). LLMs
   extract and structure (claims, causes, return dates); deterministic grading against outcomes sets the
   weights. Such a signal ships with a pre-written edge gate measured against the core model's own forecast it
   would change, a cap on its effect, a tripwire and an owner switch. When the gate passes it enters the core
   model by itself, a tripwire takes it back out, and each flip pushes once. `signal_gate.py` is the one gate:
   pundit-minutes, borrowed-role, news-limit and news-returns ([pundits](pundits.md#pundit-minutes-pundit-minutes-v1),
   [news watch](news-watch.md#learning-loop)), shown on the Pundits tab's Learning loop card. A weekly LLM miss
   review proposes the next signals to build. This auto path is the owner's standing promotion for signals built
   this way; any other signal still follows step 3.

## Six long-term bets

1. **Volume beats per-game value.** Stream every add; decide the night before.
2. **Skepticism of ESPN projections.** Lead with corrected values; ESPN appears only as a comparison.
3. **Fade luck, buy bad luck.** Shooting regresses in both directions. Never rank on raw recent form.
4. **Borrowed roles are temporary.** A role that exists because a teammate is hurt is an asset to sell.
5. **Trade the market's mistakes.** Sell what managers overvalue (star premium, borrowed roles); buy
   what they undervalue (cold shooters with stable roles).
6. **Every bet is scored.** The nightly brief and the scorecards decide weight. Hunches enter through
   tags, not shortcuts.

## Visuals over words

Every "why" is a visual: bars, ranges, dots, side-by-side comparisons. Text is a label at most. No
reason sentences in the UI.
