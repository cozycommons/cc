# Calibration from a probe log

## Recovering alpha and h from a synthetic log

Truth: alpha 1.35e-7, h 130, canonical ribeye from 5 C in a 57.5 C bath. Mean and spread over 12 noise seeds, alpha in 1e-7 m2/s. Fits start from alpha 1.20, h 400.

| log | probe noise C | alpha, h held at 400 | h kept | alpha when h kept | h when kept |
| --- | --- | --- | --- | --- | --- |
| every 5 min to 100 min | 0.1 | 1.17 +/- 0.00 | 1 of 12 | 1.42 +/- 0.00 | 104 +/- 0 |
| every 5 min to 100 min | 0.5 | 1.17 +/- 0.00 | 0 of 12 |  |  |
| every 5 min to 60 min (pulled early) | 0.1 | 1.17 +/- 0.00 | 1 of 12 | 1.39 +/- 0.00 | 111 +/- 0 |
| every 5 min to 60 min (pulled early) | 0.5 | 1.17 +/- 0.01 | 0 of 12 |  |  |
| every 10 min to 100 min | 0.1 | 1.17 +/- 0.00 | 1 of 12 | 1.42 +/- 0.00 | 103 +/- 0 |
| every 10 min to 100 min | 0.5 | 1.17 +/- 0.01 | 0 of 12 |  |  |
| every 1 min to 100 min (logging probe) | 0.1 | 1.17 +/- 0.00 | 6 of 12 | 1.33 +/- 0.01 | 140 +/- 8 |
| every 1 min to 100 min (logging probe) | 0.5 | 1.17 +/- 0.00 | 0 of 12 |  |  |
| every 5 min, tip 5 mm off mid-thickness | 0.1 | 1.21 +/- 0.00 | 0 of 12 |  |  |
| every 5 min, tip 5 mm off mid-thickness | 0.5 | 1.21 +/- 0.01 | 0 of 12 |  |  |
| every 5 min, tip 10 mm off mid-thickness | 0.1 | 1.34 +/- 0.00 | 0 of 12 |  |  |
| every 5 min, tip 10 mm off mid-thickness | 0.5 | 1.34 +/- 0.01 | 0 of 12 |  |  |
| every 5 min, thickness entered 2 mm thin (49) | 0.1 | 1.10 +/- 0.00 | 0 of 12 |  |  |
| every 5 min, thickness entered 2 mm thin (49) | 0.5 | 1.10 +/- 0.00 | 0 of 12 |  |  |
| every 5 min, start entered 3 C warm (8 C) | 0.1 | 1.11 +/- 0.00 | 0 of 12 |  |  |
| every 5 min, start entered 3 C warm (8 C) | 0.5 | 1.11 +/- 0.00 | 0 of 12 |  |  |

## What one calibration buys on the next cook

One log (5 min readings, 0.3 C noise) fitted alpha 1.17e-7 with h held at 400. The truth is alpha 1.35e-7 with h 130.

| next cook | true min | default constants | % off | fitted alpha, h still 400 | % off |
| --- | --- | --- | --- | --- | --- |
| same ribeye, classic 54.5 C | 159 | 155 | -2.4 | 159 | 0.1 |
| same ribeye, +3 C pulled | 79 | 77 | -3.0 | 79 | -0.2 |
| 38 mm boneless, 110 x 160, classic | 109 | 102 | -7.0 | 104 | -4.7 |
| 25 mm strip, classic | 55 | 47 | -14.3 | 48 | -12.2 |

## Partial logs and remaining time

Only observations through each cutoff enter the forecast. The pull is the first crossing of bath minus 0.5 C (classic), except the reported 58 C pull for Ishiwatari. The measured crossings use linear interpolation. Logsdon has no early readings. Both estimates use nominal water temperature throughout.

Independent convective slab series, 120 held-out seeds (8000–8119), 20–75 mm, split at 35 and 55 mm. Uniform diffusivity 0.95–1.50 × 10⁻⁷ m²/s and h 170–800, normal placement error (2.5 mm SD, capped at 35% of half thickness), 0.3 C Gaussian noise each minute. Coverage tests remaining time only. These logs cannot validate post-pull temperature bands.

| Set | Elapsed % | N | Static MAE min | Updated MAE min | Reduction % | Coverage % | Static fallbacks |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Measured | 25 | 5 | 19.33 | 15.43 | 20.2 | 40.0 | 2 |
| Measured | 50 | 5 | 19.33 | 13.93 | 27.9 | 60.0 | 1 |
| Measured | 75 | 5 | 19.33 | 13.59 | 29.7 | 60.0 | 0 |
| Synthetic | 25 | 120 | 23.48 | 1.65 | 93.0 | 89.2 | 0 |
| Synthetic | 50 | 120 | 23.48 | 1.23 | 94.8 | 90.8 | 0 |
| Synthetic | 75 | 120 | 23.39 | 1.18 | 95.0 | 91.7 | 0 |
| Thin | 25 | 33 | 8.13 | 0.81 | 90.1 | 84.8 | 0 |
| Thin | 50 | 33 | 8.13 | 0.53 | 93.5 | 87.9 | 0 |
| Thin | 75 | 33 | 8.13 | 0.49 | 94.0 | 87.9 | 0 |
| Medium | 25 | 43 | 19.37 | 1.53 | 92.1 | 90.7 | 0 |
| Medium | 50 | 43 | 19.37 | 1.03 | 94.7 | 93.0 | 0 |
| Medium | 75 | 43 | 19.14 | 1.04 | 94.6 | 93.0 | 0 |
| Thick | 25 | 44 | 39.0 | 2.4 | 93.9 | 90.9 | 0 |
| Thick | 50 | 44 | 39.0 | 1.96 | 95.0 | 90.9 | 0 |
| Thick | 75 | 44 | 39.0 | 1.83 | 95.3 | 93.2 | 0 |

Incremental update p95 2.15 ms across 375 prefixes (PASS against 100 ms). Overall synthetic coverage 90.6%.

The small measured set includes uncertain starts, sparse readings and varying bath conditions. Its coverage falls short of 90%. Use the band as a planning estimate. The original thermometer threshold and calendar alerts remain unchanged.

## Finish uncertainty

Separate simulation check at half of planned time, 25, 38, 51, 65 and 75 mm slabs. Vary heat transfer (oven h 23–50, pan contact 60–160% of default), diffusivity, probe location and noise. Finish at the forecast pull and compare the simulated peak and rise with the nominal 90% bands. Band scales use rounded 90th percentiles of absolute error divided by unscaled half-width on 60 training runs per method (seed 4200). Reported runs use seed 9100. These use the same v1 solver with perturbed physics, so they test sensitivity only. Real post-pull coverage and v2 coverage remain unverified.

| v1 method | Outcome | N | MAE C | Coverage % | Update p95 ms |
| --- | --- | --- | --- | --- | --- |
| Hot and pull | peak_c | 60 | 0.24 | 95.0 | 1.89 |
| Hot and pull | carryover_c | 60 | 0.21 | 96.7 | 1.89 |
| Reverse sear | peak_c | 60 | 0.57 | 93.3 | 1.03 |
| Reverse sear | carryover_c | 60 | 0.26 | 91.7 | 1.03 |

## Cold planner latency

The 100 × 400 × 600 mm slab starts at 0 °C with a 75 °C target, 7 °C boost,
180 seconds per face, diffusivity 0.6 × 10⁻⁷ m²/s and bath h of 20 W/m²·K.
These are median wall times for three runs of each full bath plan, with
fresh processes for each revision, alternating order and excluding startup.
Host load varied. The selected hot-and-pull peak stayed at 74.5 °C.

| Version | Before review (5b8a450b) | Revised |
| --- | --- | --- |
| v1 | 2.675 s | 1.914 s |
| v2 | 4.836 s | 3.595 s |

For a separate 100 × 200 × 300 mm slab at default physics with a 54.5 °C
target, 10 °C boost and 45-second sear, switching from 5 s to 20 s steps
after 20 minutes changed the peak by 0.009 °C in v1 and 0.010 °C in v2.
Both peak times moved by 5 seconds.

### Historical phase comparison before review

40 paired runs per planner and revision, alternating execution order and balancing v1 and v2. Each pair uses fresh processes with cleared solver caches, a 51 mm, 600 g steak from 4 C to 54.5 C, a 3 C boost and 45 s sear or 121 C oven. Times exclude interpreter startup, HTTP and serialization.

| Planner | Phase 3 p95 ms | Phase 4 p95 ms | Change % | ≤10% |
| --- | --- | --- | --- | --- |
| Bath | 535.6 | 541.67 | 1.13 | PASS |
| Reverse sear | 372.71 | 378.09 | 1.44 | PASS |
