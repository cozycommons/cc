# Sear and rest

## Measured sear and rest

Signed core rise errors at logged times. Untimed readings use distance to the rest range. See [validation](validation.md) for the sealed bath scores and source limitations.

| source | solver | rise C | v1 error C | v2 error C | absolute error reduction % |
| --- | --- | --- | --- | --- | --- |
| rest_stefan2020_fillet40_chilled | 1D | 36.0 | -33.044 | -32.246 | 2.4 |
| rest_stefan2020_fillet40_chilled | 2D | 36.0 | -32.530 | -32.245 | 0.9 |
| sear_moya2021_19mm_done | 1D | 38.0 | -15.918 | 1.349 | 91.5 |
| sear_moya2021_19mm_done | 2D | 38.0 | -11.139 | 0.620 | 94.4 |
| sear_moya2021_19mm_medium | 1D | 23.7 | -10.810 | 2.247 | 79.2 |
| sear_moya2021_19mm_medium | 2D | 23.7 | -4.858 | 1.964 | 59.6 |
| sear_moya2021_19mm_veryrare | 1D | 10.0 | -5.915 | 0.909 | 84.6 |
| sear_moya2021_19mm_veryrare | 2D | 10.0 | -0.812 | 0.874 | -7.7 |
| sear_moya2021_26mm_done | 1D | 39.3 | -18.412 | 1.325 | 92.8 |
| sear_moya2021_26mm_done | 2D | 39.3 | -13.633 | -0.619 | 95.5 |
| sear_stefan2020_fillet40_bath50 | 1D | 2.0 | -1.496 | -1.159 | 22.5 |
| sear_stefan2020_fillet40_bath50 | 2D | 2.0 | -1.277 | -1.164 | 8.9 |
| sear_stefan2020_ribeye20_bath47 | 1D | 13.0 | -4.331 | -3.599 | 16.9 |
| sear_stefan2020_ribeye20_bath47 | 2D | 13.0 | -4.193 | -3.599 | 14.2 |
| sear_stefan2020_ribeye20_bath52 | 1D | 8.0 | -0.262 | 0.000 | 100.0 |
| sear_stefan2020_ribeye20_bath52 | 2D | 8.0 | -0.209 | 0.000 | 100.0 |
| sear_stefan2020_ribeye20_chilled | 1D | 40.0 | -23.511 | -21.307 | 9.4 |
| sear_stefan2020_ribeye20_chilled | 2D | 40.0 | -22.660 | -21.307 | 6.0 |

## Questionable 34 mm trace, excluded from gates

Signed core rise errors at logged times. Untimed readings use distance to the rest range. See [validation](validation.md) for the sealed bath scores and source limitations.

| source | solver | rise C | v1 error C | v2 error C | absolute error reduction % |
| --- | --- | --- | --- | --- | --- |
| sear_moya2021_34mm_done | 1D | 39.4 | -29.685 | -13.942 | 53.0 |
| sear_moya2021_34mm_done | 2D | 39.4 | -23.739 | -15.816 | 33.4 |

## Oven sanity check

140 mm cylindrical rib roast, 3600 g, 4 C start, still air, 130 F peak target, no pan. Dry rest disables evaporation alone at the same pull. v2 treats the dry exterior as a thin resistance with negligible heat capacity. The temperature at the evaporation front drives conduction. The response reports the hotter exterior. The 325 F recipe estimate of about 130 min is an approximate check only. The hot-oven rise remains high and needs probe data.

| oven F | version | pull min | min to 120 F if left in | surface at pull C | pull core C | carryover F | dry rest F | peak min after pull |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 200 | v1 | 221.75 | 230.5 | 66.27 | 47.51 | 12.51 | 12.51 | 72.33 |
| 200 | v2 | 254.25 | 242.0 | 68.95 | 50.44 | 7.22 | 8.06 | 53.17 |
| 225 | v1 | 213.75 | 224.25 | 66.69 | 47.18 | 13.11 | 13.11 | 73.17 |
| 225 | v2 | 210.0 | 214.0 | 78.66 | 48.25 | 11.2 | 12.51 | 59.83 |
| 250 | v1 | 207.5 | 219.25 | 67.02 | 46.9 | 13.62 | 13.62 | 74.0 |
| 250 | v2 | 189.5 | 199.0 | 91.58 | 47.1 | 13.22 | 14.75 | 62.5 |
| 300 | v1 | 198.5 | 212.25 | 67.52 | 46.45 | 14.41 | 14.41 | 75.0 |
| 300 | v2 | 167.25 | 181.5 | 119.26 | 45.78 | 15.61 | 17.38 | 65.33 |
| 325 | v1 | 195.25 | 209.75 | 67.72 | 46.28 | 14.7 | 14.7 | 75.33 |
| 325 | v2 | 160.75 | 176.25 | 133.57 | 45.4 | 16.29 | 18.12 | 66.0 |
| 375 | v1 | 190.25 | 205.75 | 68.03 | 46.03 | 15.17 | 15.17 | 75.83 |
| 375 | v2 | 152.5 | 169.0 | 162.58 | 44.99 | 17.05 | 18.94 | 66.67 |
| 450 | v1 | 185.0 | 201.5 | 68.36 | 45.76 | 15.69 | 15.69 | 76.5 |
| 450 | v2 | 143.5 | 162.75 | 202.39 | 44.14 | 18.61 | 20.74 | 68.83 |

## Evidence needed before changing the default

v1 remains the default. Moya is development data from raw strips. Stefan gives sparse or untimed endpoints. We have no independent, synchronized oven, pan and rest series that locates the carryover peak. Recipe times and simulated dry rests are sanity checks only.

1. Freeze both versions before collecting held-out cooks. Use at least three independent pieces per condition. Include 19, 26 and 50 mm steaks from a bath and a low oven, and a 140 mm roast in a 225, 325 and 450 F oven. Include a no-sear control, single-flip 45 and 60 s per side finishes, and a repeated-flip finish.
2. Record cut, shape, three dimensions in mm, bone and fat thickness, weights in g before cooking, at pull and after rest, initial core, pat drying, bag removal, oil, contact pressure, rack or plate, cover, fan, room temperature and relative humidity. Calibrate probes together and record uncertainty. Photograph tip locations, verify the centre within 1 mm after cutting and flag displaced probes.
3. On one monotonic clock sample core, both face temperatures, bath or oven air at rack height and pan surface in C every second. Start before heating. Timestamp pull, transfers, each face contact and release, flips, and rest start to the second. Continue through at least ten minutes of falling core. Retain raw traces and record gaps.
4. Export one CSV per cook with elapsed seconds, phase, contacting face, core, faces, medium, pan and ambient temperatures, plus metadata and the event log. With no refit, publish paired timing, core RMSE, surface error, rise and peak-time errors by condition. Require better hot-oven timing and surface error, no low-oven regression, core RMSE ≤1.5 C, time within 10%, rise within 1.5 C and peak within 5 min before promotion. Keep questionable traces separate.

## v1 sear sweep, canonical ribeye (51 mm)

The planner pulls at 77 min (core 50.3 C) expecting 54 C. The last column is where the core really peaks if the sear is the one in that row.

| sear | seconds a side | heat in, kJ/m2 | classic carryover C | gray band mm | past target mm | pull +3 C at, min | pull core C | planner's pull lands at C |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| default: h 400 to 100 C | 30 | 234 | 0.9 | 2.3 | 9.5 | 80 | 51.1 | 53.5 |
| default: h 400 to 100 C | 45 | 308 | 1.3 | 3.6 | 12.1 | 77 | 50.3 | 54.0 |
| default: h 400 to 100 C | 90 | 484 | 2.5 | 5.6 | 25.5 | 70 | 48.8 | 55.3 |
| h 200 to 100 C | 30 | 166 | 0.6 | 1.6 | 7.5 | 84 | 51.8 | 53.1 |
| h 200 to 100 C | 45 | 227 | 0.9 | 2.3 | 9.5 | 80 | 51.1 | 53.5 |
| h 200 to 100 C | 90 | 380 | 1.9 | 4.2 | 14.7 | 73 | 49.4 | 54.6 |
| h 800 to 100 C | 30 | 291 | 1.2 | 2.9 | 11.4 | 78 | 50.6 | 53.9 |
| h 800 to 100 C | 45 | 372 | 1.7 | 4.2 | 14.1 | 74 | 49.7 | 54.4 |
| h 800 to 100 C | 90 | 557 | 3.0 | 6.2 | 25.5 | 70 | 48.8 | 55.8 |
| h 1600 to 100 C | 30 | 329 | 1.4 | 3.6 | 12.8 | 76 | 50.2 | 54.1 |
| h 1600 to 100 C | 45 | 412 | 2.0 | 4.2 | 15.4 | 72 | 49.2 | 54.7 |
| h 1600 to 100 C | 90 | 600 | 3.3 | 6.9 | 25.5 | 64 | 46.6 | 56.1 |
| h 400 to 150 C | 30 | 490 | 2.4 | 5.6 | 18.6 | 70 | 48.8 | 55.2 |
| h 400 to 150 C | 45 | 647 | 3.5 | 6.9 | 25.5 | 63 | 46.3 | 56.4 |
| h 400 to 150 C | 90 | 1017 | 6.2 | 10.1 | 25.5 | 50 | 40.9 | 59.2 |
| h 400 to 200 C | 30 | 747 | 4.1 | 7.5 | 25.5 | 60 | 45.1 | 57.0 |
| h 400 to 200 C | 45 | 986 | 5.8 | 10.1 | 25.5 | 52 | 41.9 | 58.8 |
| h 400 to 200 C | 90 | 1549 | 10.2 | 15.4 | 25.5 | 38 | 33.5 | 63.2 |
| h 150 to 200 C (dry surface, hot pan) | 30 | 442 | 2.1 | 4.9 | 16.0 | 71 | 48.9 | 54.9 |
| h 150 to 200 C (dry surface, hot pan) | 45 | 615 | 3.3 | 6.9 | 25.5 | 64 | 46.7 | 56.2 |
| h 150 to 200 C (dry surface, hot pan) | 90 | 1058 | 6.5 | 10.8 | 25.5 | 49 | 40.4 | 59.5 |

## v1 sear sweep, 25 mm slab

The planner pulls at 19 min (core 46.4 C) expecting 54 C. The last column is where the core really peaks if the sear is the one in that row.

| sear | seconds a side | heat in, kJ/m2 | classic carryover C | gray band mm | past target mm | pull +3 C at, min | pull core C | planner's pull lands at C |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| default: h 400 to 100 C | 30 | 232 | 3.1 | 2.4 | 12.5 | 21 | 48.4 | 52.7 |
| default: h 400 to 100 C | 45 | 307 | 4.5 | 3.4 | 12.5 | 19 | 46.4 | 54.1 |
| default: h 400 to 100 C | 90 | 483 | 7.8 | 5.3 | 12.5 | 14 | 40.4 | 57.7 |
| h 200 to 100 C | 30 | 165 | 2.1 | 1.8 | 7.2 | 23 | 50.1 | 51.5 |
| h 200 to 100 C | 45 | 226 | 3.1 | 2.4 | 12.5 | 21 | 48.4 | 52.7 |
| h 200 to 100 C | 90 | 379 | 5.9 | 4.0 | 12.5 | 16 | 43.6 | 55.7 |
| h 800 to 100 C | 30 | 289 | 4.1 | 3.0 | 12.5 | 20 | 47.0 | 53.6 |
| h 800 to 100 C | 45 | 370 | 5.5 | 4.0 | 12.5 | 17 | 44.4 | 55.2 |
| h 800 to 100 C | 90 | 556 | 9.1 | 6.2 | 12.5 | 13 | 37.8 | 59.1 |
| h 1600 to 100 C | 30 | 327 | 4.7 | 3.7 | 12.5 | 18 | 46.0 | 54.3 |
| h 1600 to 100 C | 45 | 410 | 6.2 | 4.6 | 12.5 | 16 | 43.4 | 56.0 |
| h 1600 to 100 C | 90 | 599 | 9.9 | 6.9 | 12.5 | 12 | 36.2 | 59.9 |
| h 400 to 150 C | 30 | 487 | 7.4 | 5.3 | 12.5 | 15 | 41.7 | 57.1 |
| h 400 to 150 C | 45 | 644 | 10.3 | 7.2 | 12.5 | 12 | 36.9 | 60.0 |
| h 400 to 150 C | 90 | 1014 | 17.3 | 12.5 | 12.5 | 7 | 23.9 | 67.3 |
| h 400 to 200 C | 30 | 742 | 11.9 | 12.5 | 12.5 | 11 | 34.8 | 61.6 |
| h 400 to 200 C | 45 | 982 | 16.3 | 12.5 | 12.5 | 8 | 27.4 | 66.1 |
| h 400 to 200 C | 90 | 1545 | 27.0 | 12.5 | 12.5 | 3 | 8.9 | 77.0 |
| h 150 to 200 C (dry surface, hot pan) | 30 | 440 | 6.6 | 4.6 | 12.5 | 16 | 43.1 | 56.2 |
| h 150 to 200 C (dry surface, hot pan) | 45 | 613 | 9.7 | 6.6 | 12.5 | 13 | 38.1 | 59.4 |
| h 150 to 200 C (dry surface, hot pan) | 90 | 1056 | 18.0 | 12.5 | 12.5 | 7 | 23.9 | 67.9 |

## v1 rest

| air | steak | classic carryover C | core peaks, min after the pull |
| --- | --- | --- | --- |
| still air, h 10 | ribeye | 1.3 | 14.8 |
| still air, h 10 | 25 mm | 4.5 | 6.1 |
| h 5 | ribeye | 1.8 | 19.3 |
| h 5 | 25 mm | 5.2 | 7.3 |
| h 20 (draught, wet surface) | ribeye | 0.9 | 11.7 |
| h 20 (draught, wet surface) | 25 mm | 3.6 | 5.0 |
| h 40 (on a cold plate, or fanned) | ribeye | 0.5 | 9.2 |
| h 40 (on a cold plate, or fanned) | 25 mm | 2.8 | 4.1 |
