# Cozy Chefs

Cozy Chefs (`/chefs`) is one app: kitchen planners that work out the heat
through the meat, with one card on the home page. Sous vide
(`/chefs/sousvide`, `docs/cozy-sous-vide.md`) was the first; oven roasting
(`/chefs/roast`) is the second, and a steak cooked from frozen
(`/chefs/frozen`) and a whole roast fish (`/chefs/fish`) came next. The old `/sousvide` page link redirects to
`/chefs/sousvide`, keeping its screen hash. Each technique is its own page and
the first two share the sous vide heat model
(`projects/commons/backend/sousvide/model.py`). The frozen steak and the fish have
their own, which run in the browser.

## Science & Sources

`/chefs/science` links the safety guidance, heat equations, assumptions and
measured cook comparisons behind the planners. Each plan labels estimates
and marks personalization when it uses fitted parameters. “Why this works”
opens the supporting explanation. No planner checks pasteurization.

When the defaults change, rerun the bath comparisons in
`projects/commons/backend/sousvide/experiments/validate.py` and update the
reported errors and source links in the science page and sous vide answer.

## Live pull estimates

`POST /chefs/roast/forecast` and `POST /sousvide/forecast` use the plan selected at
Start. The standalone app computes roast forecasts in its browser worker. Its
HTTP Worker also accepts `POST /api/chefs/roast/forecast` without an account.

Send `thickness_mm`, `shape`, `model_version`, optional `alpha` in the planner's
units, `minutes`, `peak_c`, `carryover_c`, `curve` and `readings`. Both arrays
hold pairs of minutes since start and degrees Celsius. Build `curve` from the
plan's `min` and `core` through the last oven or bath point, excluding the
finish. For a bath use `core_peak_c` and its difference from `pull_core_c`,
and include `switch_minutes` for hot then drop. For an oven include `reached`.

The response gives `pull_minutes` since start, `remaining_minutes` at the last
reading, `peak_c`, `carryover_c`, `model_version`, `fallback` and `fit_quality`.
`prediction_interval` contains `level` (0.9) and low/high pairs for remaining
minutes, peak and carryover. The fit replays up to 60 observations, estimates
one heating rate using Huber weights and averages over three probe positions.
Information gain is the fractional reduction in rate variance from the geometry
prior. The carryover estimate scales the planned rise by half the fractional
rate change, an approximation tested in the [replay report](../projects/commons/backend/sousvide/experiments/results/calibration.md).

Both forecasts use unweighted errors across the log and the last ten
minutes (at least three samples) to flag a poor fit. If either RMS exceeds
5 °C or the core stalls or cools during expected heating, the forecast
returns `off_track` and falls back to the original plan. The page asks the
cook to check the heat and probe. Weak signals, unreachable targets and
scheduled bath drops keep the static plan. A time rescaling would shift the
bath change. Probe estimates never
rewrite temperature alarms, calendar times or saved calibration. The bands
are estimates. Coverage on the five measured bath logs fell below nominal.

## Alarms

Every cooking page can set alarms in the phone's own calendar, which rings with the page
closed and needs no account. They come from
[`GET /sousvide/alarm.ics`](cozy-sous-vide.md). Fish and frozen steak ring at the next poke and
at the likely time, with no early warning because these cooks are short. A roast under 300 °F
rings at the planned pull and 10 minutes before. An alarm stays where it was set: a later poke
or live estimate does not move it.

## The poke game

Fish and frozen steak are one game (`PokeGame.jsx`). You set the thickness by dragging the
character, put it in, and it asks for a **Temp check**: a thermometer reading, called a poke in
the code. The food reacts to the number before you send it (`vibe`). It ends with a last check
after a 5 minute rest: under the doneness, the food goes back in. Each page passes its own
settings (`FishApp.jsx`, `FrozenApp.jsx`). The cook stays in the browser for up to 6 hours.

The game and the Chefs home page are pixel art, like the sous vide replay. `pixelFood.js` draws
the scene and the food on a 120 × 92 canvas 8 times a second (`PixelStage.jsx`), coloring each
pixel of the food by the temperature at its depth. The sous vide sprites (`Sprites.jsx`) are the
extras. With reduced motion it draws only when
something changes. Lettering is Jersey 10 (SIL Open Font License, in `chefs/fonts/`), picked
because 5, 8 and S stay easy to tell apart. Instructions and safety notes keep the plain font.

The plan alone is a weak guess, so `poke.js` simulates 90 fish or 60 steaks across the ranges
below, plus 8 % either way on the thickness. A reading weights them by how well they match
(2 °C of error allowed), and the next poke is asked for when the earliest tenth would be
ready. If none fits within 6 °C, the page asks about the tip and gives no time.

In simulated cooks the estimate didn't hold, one reading cut the typical miss from 2.5 to
0.8 minutes for a 1½″ fish and from 1.4 to 0.3 for a 1″ frozen steak (`poke.test.js` checks that
it at least halves). That assumes the model's shape is right. No real cook has tested it. The
first poke comes at 60 % of the earliest likely finish for fish and 90 % for steak, whose middle
is often still frozen before that.

A single rule, 12 minutes × inches^1.5, is within about 10 % of the plan for a whole fish or a
frozen steak. The simulation earns its keep only with a reading.

## Visits and problems

Chefs counts visits, load time and page problems with [our own counter](admin-analytics/README.md#measure-a-cozy-app).
They show in `/admin` → **Usage**. Problems are recorded there and do not alert anyone.

## Oven roast

`/chefs/roast` plans two methods:

- **Reverse sear.** A steak in a low oven (200 to 300 °F) until the center is
  short of the target, then a hard sear (the sous vide planner's sear model) and
  a rest.
- **Roast.** A steak or a roast (a cylinder: diameter and weight) in the oven,
  then a rest. Browning comes from the oven.

The page leads with the number a cook acts on: the center temperature to pull
at, so the rest carries it to the target. It also gives the time in the oven,
how far the rest climbs, a chart of the center and surface, the cross-section,
and the same doneness at the method's other oven temperatures.

### The model

`projects/commons/backend/chefs/roast.py` runs `sousvide.model.Body` with air outside instead of
water. Two constants carry everything the bath never needed:

- **`WET_SURFACE_C` = 70 °C.** A wet meat surface in a dry oven sits near the
  air's wet-bulb temperature, the same plateau that stalls a brisket. The oven
  drives the surface toward it (`Oven.boundary`). That is what keeps carryover
  where cooks see it: 10 to 15 °F for a big roast.
- **`H_OVEN`** = 35 W/(m² K) with the fan off, 50 with it on. It is an effective
  coefficient that includes evaporation, chosen against published times. A
  four-rib roast at 200 °F reaching 120 °F in 3.5 to 4 h lands. A 2″ steak at
  250 °F comes out about 15 % longer than recipes say. Recipes disagree with
  each other by about 2× on steaks.

Known limit: a hot oven (300 °F and up) comes out far too slow and too pink at the
edge: 186 minutes for a 7 lb rib roast at 325 °F, where published charts give about 105.
The page shows no time, chart or alarm from 300 °F, only the pull temperature. A real surface dries there and climbs toward boiling. A plateau that rises
with the oven fixes the times, but brings carryover back to 25 to 35 °F (tried
in November 2026). The likely missing piece is evaporative cooling during the
rest. Below that, the page warns when the center stays under 130 °F for more than 4 hours.

Targets stop at 145 °F (`MAX_TARGET_C`). Past that, the surface plateau would cap
the center.

### Tuning to your oven

A thermometer left in from the start logs a reading a minute: an iBBQ Bluetooth
probe through `sousvide/probe.js`, or readings tapped in by hand. "Pulled it:
save" keeps the cook in the browser (`chefs.roast.cooks`, the last 10). Cooks
with three or more readings go to `POST /chefs/roast/tune`, which fits this
oven's coefficient by least squares (`fit_oven`), separately for fan on and
off. The page stores the fit (`chefs.roast.oven`) and passes it to every later
plan as `h`. The meat's diffusivity stays the sous vide fit's value (`alpha`),
because in an oven the surface, not the meat, sets the pace.

Tuning fits the oven's pace. It can't fix the carryover, which depends on the
model's surface plateau, not on `h`.

### Saved cooks

Cooks live in the browser first (`projects/commons/web/src/chefs/cooks.js`), so a cook
logged signed out or offline is never lost. Signed in, each finished cook is
also saved to the account, and signing in merges both ways: cooks only in this
browser are uploaded (older ones get an id then), and cooks from another device
are kept here. Whenever the merge changes an oven setting's cooks, the page
refits that setting, so a phone and a laptop plan with the same oven.

On [chefs.cozycommons.dev](https://chefs.cozycommons.dev) an account's cooks are
in the Chefs Worker's Durable Object. The Postgres table below is the older store,
kept until its [cutover](../projects/chefs/README.md#moving-the-old-cooks) finishes.

The table is `chefs_cooks` (migration `0099_dice_chefs.sql`): one row per cook,
with the page's form as `setup` and the readings as a JSON array in the row.
Readings come at most one a minute and are only ever read whole, so they don't
get a table of their own. `equipment` (`oven:still`, `oven:fan`) is what a fit
belongs to. Tunings aren't stored, because they follow from the latest ten
cooks on the equipment. "Forget" deletes that equipment's cooks, here and in the
account, so no device refits it. The browser makes each cook's id, so a retried
save or a second import is harmless. An id that belongs to someone else's cook
is refused. The table is server-only: RLS on, no grants to `anon` or
`authenticated`, and the API reaches it with the service role.

## Steak from frozen

`/chefs/frozen` takes a boneless steak's thickness and a doneness. Below 1½″ it
gives the pan schedule: two minutes a side, then a flip every minute on high heat.
The time varies too much from one pan and steak to the next to trust without a poke. From 1½″ it switches to 90 seconds a side and a
275 °F oven, pulling 5 °F short, and doesn't predict the oven time. The method
comes from
[@ash.atethat's video](https://www.tiktok.com/@ash.atethat/video/7724859792476392718).
The video gives no thickness, total time or temperature.

`projects/commons/web/src/chefs/frozen.js` solves the heat equation across the
thickness by enthalpy, so thawing takes its latent heat. A plan takes about 10 ms,
so it runs in the page and has no API or Python copy. The constants:

| Constant | Value | Basis |
| --- | --- | --- |
| Freezing point, water | −1.7 °C, 71.7 % (part of it bound) | ASHRAE values for lean sirloin |
| Thawed diffusivity | 1.8 × 10⁻⁷ m²/s, range 1.2 to 2.4 | The thawed Kansas State steaks. Higher than the bath's 1.2, which would make them 40 % slow |
| Pan | 400 W/(m² K) toward 130 °C, range 115 to 150 | The climb in SteakAdvisor's rests. An effective value for a wet face, not the pan's temperature |
| Open face and rest | v2's `air` stage | `sousvide/thermal.py` |

`frozenEvidence.js` holds the measured cooks and the model's result for each.
`frozen.test.js` replays them, so the table on the science page can't go stale.
No published log of a frozen steak cooked only in a pan was found. Known limits:

- Frozen patties between two plates come out 26 to 35 % slow.
- At this diffusivity the model runs 8 °C or more hot at the end of the Moya pan cooks in
  `sousvide/experiments/data`, which used narrow strips with open sides.
- The rest peaks up to 8 minutes later than measured, so the page's 5 minute rest is
  the measured one.
- An oven stage on this model ran 27 to 38 minutes for a 1″ steak where
  [Cook's Illustrated](https://www.americastestkitchen.com/cooksillustrated/how-tos/8741-the-science-of-cooking-frozen-steaks)
  took 18 to 22 (thickness not given), so the page quotes theirs.

## Whole roast fish

`/chefs/fish` takes a whole or butterflied fish's thickest part and a doneness, and
gives the temperature to pull at and a time at 425 °F. The method comes from
[@brickitybrick.cooks' video](https://www.tiktok.com/@brickitybrick.cooks/video/7720382056894663950),
which gives no roasting times or temperature for the fish.

`projects/commons/web/src/chefs/fish.js` conducts heat from the surface to the center.
A plan takes about a millisecond, so it runs in the page. The constants:

| Constant | Value | Basis |
| --- | --- | --- |
| Cod | 0.515 W/(m K), 3650 J/(kg K), 1060 kg/m³ | Skipnes et al. (2007), through Blikra et al. |
| Oven to fish | 30 W/(m² K), range 18 to 55 | 14 matches a foil-wrapped salmon fillet in a home oven, plus about 15 of radiation without foil. 55 was measured in a fan oven |
| Shape | 0.25 for a whole fish, range 0 to 0.5; 0 butterflied | (thickness / width)², from a flounder to a slim round fish |
| Surface | Held at or below 100 °C | Wet flesh, as in Blikra et al. |

`fishEvidence.js` holds the measured cooks and `fish.test.js` replays them. Known limits:

- No published temperature log of a whole fish in an oven was found. The measured pieces are
  15 mm thick or less.
- The two cod cooks come out 8 % fast with nothing fitted. The salmon set the oven's heat, so
  it isn't a test.
- America's Test Kitchen's 15 to 20 minutes for a 1½ to 2 lb fish at 500 °F gives no thickness.
  The model gives 14 minutes at 1¼″ and 25 at 1¾″.
- The climb during the rest isn't modelled, because no measurement of it for fish was found.
  The plan pulls 5 °F short and asks for a second reading.
- Bones, the belly cavity and evaporation below boiling are left out.

## Model compatibility

The default v1 oven solver follows carryover for up to four hours, correcting
early cutoffs on thick roasts. `true_peak_after_min` records the maximum and
`peak_after_min` remains the earlier serving estimate within 0.3 °C of it.
A rising core at the cap sets `rest_truncated`. The shared bath solver also
corrects the [effective width of a middle rib](cozy-sous-vide.md) in v1.
The oven planner takes boneless geometries.

Each oven setting keeps the diffusivity used to fit its heat transfer
coefficient. Older entries use 1.2 in units of 10⁻⁷ m²/s. When bath calibration
changes, planning uses the saved pair until the oven logs yield a new fit.
Without logs the saved pair stays in use.

## Experimental surface model

Pass `model_version=v2` to the roast planner to try a temperature-dependent
radiation term, a drying surface and evaporative cooling during rest. The
response includes `model_version`, which defaults to `v1`. The oven fit still
uses v1. In v2 the oven and pan coefficients are provisional conversions of
the legacy inputs. The oven surface is the exterior of a thin drying layer.
The temperature underneath drives heat into the meat. A reverse sear takes
60 seconds on each face, or two minutes from pull to rest.

Finite axes share fractional changes toward the temperature where the wet
surface has zero net heat flux. Rest uses 5 W/m²·K of convection plus
radiation, about 10 W/m²·K total near room temperature. At 200 °F the revised
140 mm cylinder takes 254 minutes to pull. The full 2D replay at that time
peaks within 0.1 °C of the reduced model.

The [sear and oven comparisons](../projects/commons/backend/sousvide/experiments/results/sear.md)
include a dry-rest control and the probe protocol needed before switching defaults.

## API

- `GET /chefs/roast/plan`: `method` (`reverse_sear`, `roast`), `shape` (`slab`,
  `cylinder`), `thickness_mm` (a roast's diameter), `weight_g`, `width_mm`,
  `length_mm`, `start_c`, `target_c` (45 to 63), `oven_c`, `fan`, and optionally
  `h` and `alpha`.
- `POST /chefs/roast/tune`: `{fan, alpha?, cooks: [{shape, thickness_mm,
  start_c, weight_g?, oven_c, readings: [[minute, core_c], ...]}]}`, which
  returns `h`.
- Signed in (a Commons bearer token):
  - `GET /chefs/cooks?equipment=oven:still` returns the latest ten cooks,
    newest first.
  - `PUT /chefs/cooks/{id}` saves `{id, technique, equipment, started_at, setup,
    readings}` once. It returns 204, or 409 when the id belongs to someone
    else's cook or the account already holds 1,000 cooks.
  - `DELETE /chefs/cooks?equipment=...` forgets that equipment's cooks.

## Next

- Sous vide cooks (`sousvide.cooks`) can join `chefs_cooks` with
  `technique='sousvide'` and the bath as `equipment`, with no migration.
- Cook a real fish and a real frozen steak with the poke game and compare its times.
- From frozen: predict the oven finish, remember the pan between cooks, and cover bone-in steaks.
- Fish: other oven temperatures, fillets, and foil or salt crusts.
- Microwave: the same solver with a heat source inside the outer 1 to 2 cm, a
  water-test wattage calibration, and standing time.
