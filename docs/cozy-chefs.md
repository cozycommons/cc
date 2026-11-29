# Cozy Chefs

`/chefs` collects the kitchen planners that work out the heat through the meat.
Sous vide (`/sousvide`, `docs/cozy-sous-vide.md`) was the first; oven roasting
(`/chefs/roast`) is the second. Each technique is its own page and its own
backend module, and they share the sous vide heat model
(`backend/sousvide/model.py`).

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

`backend/chefs/roast.py` runs `sousvide.model.Body` with air outside instead of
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

Known limit: a hot oven (300 °F and up) comes out too slow and too pink at the
edge. A real surface dries there and climbs toward boiling. A plateau that rises
with the oven fixes the times, but brings carryover back to 25 to 35 °F (tried
in November 2026). The likely missing piece is evaporative cooling during the
rest. Until that's modelled, the page calls hot-oven times and gray bands rough.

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

## API

- `GET /chefs/roast/plan`: `method` (`reverse_sear`, `roast`), `shape` (`slab`,
  `cylinder`), `thickness_mm` (a roast's diameter), `weight_g`, `width_mm`,
  `length_mm`, `start_c`, `target_c` (45 to 63), `oven_c`, `fan`, and optionally
  `h` and `alpha`.
- `POST /chefs/roast/tune`: `{fan, alpha?, cooks: [{shape, thickness_mm,
  start_c, weight_g?, oven_c, readings: [[minute, core_c], ...]}]}`, which
  returns `h`.

## Next

- Saving cooks to a signed-in profile rather than the browser: the Chefs data
  layer (a migration with cooks, readings and tunings tables), proposed
  separately.
- Microwave: the same solver with a heat source inside the outer 1 to 2 cm, a
  water-test wattage calibration, and standing time.
