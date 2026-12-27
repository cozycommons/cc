# The canonical bone-in ribeye

Bath h = 400, pan h = 400 at 100 C, air h = 10 at 22 C (W/m² K). Meat k = 0.46 W/m K, alpha = 1.2e-07 m²/s. Start 5 C unless varied.

Percentages above target + 2 C and gray (> 65 C) use peak temperatures by edible volume, including fat and excluding bone. Line refers to the thickness at the center of the meat or first lobe.

Longitudinal uncertainty. The 2-D section is at mid-length. A separate 1-D meat factor approximates heat along the rib. It omits the different axial diffusivity in bone and fat and end cooling of the uniform finish. Errors below compare with this approximation. The additional difference from a full 3-D solution is unquantified.

1.33 kg at 1050 kg/m^3 is 1267 cm^3; at 51 mm thick, 248 cm^2 of footprint, taken as 180 x 140 mm. From 5 C to 54.5 C.

## Classic bath at 54.5 C until the coldest meat is at 54 C

"% off" is positive when the simpler model is too long. The lobe is the meat between the open edge and the bone. The planner column is its middle-bone rule; for the bone along one edge the planner uses the box instead.

| layout | bone | minutes | coldest meat, mid-thickness | meat mid-lobe reads, C over coldest | 5 mm from bone reads, C over coldest | planner, bone in the middle, min | % off | bone as meat (180 x 140 box) min | % off | 51 mm slab min | % off |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bone along the length, through the middle | marrow core | 155 | 5 mm from the bone | 0.11 | 0.0 | 155 | -0.2 | 173 | 11.5 | 194 | 24.8 |
| bone along the length, through the middle | marrow k 0.22 | 165 | against the bone | 0.16 | 0.01 | 155 | -6.1 | 173 | 4.9 | 194 | 17.5 |
| bone along the length, through the middle | marrow k 0.42 | 149 | 10 mm from the bone | 0.09 | 0.01 | 155 | 3.9 | 173 | 16.1 | 194 | 29.9 |
| bone along the length, through the middle | solid cortical | 146 | 12 mm from the bone | 0.07 | 0.02 | 155 | 6.5 | 173 | 19.0 | 194 | 33.2 |
| bone across the length, through the middle | marrow core | 161 | 13 mm from the bone | 0.09 | 0.01 | 155 | -3.5 | 173 | 7.8 | 194 | 20.6 |
| bone along one edge | marrow core | 172 | 44 mm from the bone | 0.02 | 0.17 | 155 | -9.9 | 173 | 0.7 | 194 | 12.7 |
| through the middle, 6 mm fat seam beside it | marrow core | 154 | against the bone | 0.14 | 0.01 | 155 | 0.5 | 173 | 12.3 | 194 | 25.7 |
| no bone (all meat) |  | 173 | center | 0.14 | 0.0 | 155 | -10.5 | 173 | 0.0 | 194 | 11.9 |

## Central rib, hot then pull with a 45 s sear per side

First 10 s bath step at which every meat node reaches 54 C at some point. Finish samples the entire field when the pull-cold spot peaks. The lowest individual peak can occur elsewhere and at another time. Maximum absolute time error 1.88679%.

| bath | pull min | cold x mm | pull C | peak there C | finish cold x mm | finish cold C | lowest peak x mm | lowest peak C | planner min | % off | planner pull core C | bone as meat min | % off | 51 mm slab min | % off | over line % | over section % | gray line % | gray section % |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| +0 | 128.0 | 51.0 | 53.27 | 54.96 | 0.0 | 44.97 | 13.0 | 54.0 | 127.83 | -0.1 | 53.3 | 119 | -6.8 | 132 | 3.4 | 44.74 | 42.76 | 13.16 | 13.16 |
| +1 | 95.17 | 50.0 | 51.83 | 54.28 | 0.0 | 44.66 | 13.0 | 54.0 | 95.33 | 0.2 | 51.8 | 105 | 10.2 | 115 | 21.0 | 44.74 | 40.88 | 13.16 | 13.16 |
| +2 | 83.83 | 50.0 | 51.11 | 54.07 | 0.0 | 44.75 | 56.0 | 54.01 | 83.33 | -0.6 | 50.8 | 95 | 13.1 | 104 | 23.5 | 44.74 | 42.76 | 13.16 | 13.16 |
| +3 | 77.33 | 50.0 | 50.74 | 54.1 | 0.0 | 44.92 | 56.0 | 54.02 | 76.67 | -0.9 | 50.3 | 87 | 12.9 | 95 | 22.6 | 44.74 | 49.74 | 13.16 | 14.14 |
| +4 | 72.0 | 49.0 | 50.34 | 54.13 | 0.0 | 45.04 | 56.0 | 54.0 | 71.33 | -0.9 | 49.8 | 81 | 13.0 | 88 | 22.0 | 50.0 | 54.53 | 13.16 | 15.37 |
| +5 | 67.67 | 49.0 | 49.97 | 54.16 | 0.0 | 45.19 | 56.0 | 54.01 | 66.83 | -1.2 | 49.3 | 76 | 12.8 | 82 | 21.4 | 50.0 | 58.86 | 18.42 | 16.49 |
| +8 | 57.83 | 48.0 | 48.82 | 54.28 | 0.0 | 45.63 | 56.0 | 54.01 | 56.83 | -1.7 | 47.7 | 65 | 12.7 | 70 | 20.2 | 55.26 | 68.3 | 18.42 | 19.74 |
| +10 | 53.0 | 48.0 | 48.06 | 54.33 | 0.0 | 45.97 | 56.0 | 54.02 | 52.0 | -1.9 | 46.7 | 60 | 12.6 | 63 | 19.5 | 60.53 | 71.69 | 18.42 | 21.43 |

## Meat past target + 2 C (56.5 C), mm

Depths at the pull times above: first straight out of the bath, then after the sear and rest. The bone side is measured from the bone into the meat along the mid-plane.

| bath | bath only: under the face | bath only: in from the open edge | bath only: out from the bone | seared: under the open face, mid-lobe | seared: under the face, 3 mm from the bone | seared: in from the open edge, mid-thickness | seared: out from the bone, mid-thickness | gray band (65 C) under the face | planner past target | planner gray |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| +0 | 0.0 | 0.0 | 0.0 | 11.4 | 11.4 | 0.0 | 0.0 | 3.4 | 10.8 | 3.6 |
| +1 | 0.0 | 0.0 | 0.0 | 11.4 | 10.1 | 0.0 | 0.0 | 3.4 | 9.5 | 3.6 |
| +2 | 0.0 | 0.0 | 0.0 | 11.4 | 10.1 | 0.0 | 0.0 | 3.4 | 9.5 | 3.6 |
| +3 | 2.0 | 3.5 | 0.0 | 11.4 | 10.1 | 3.5 | 0.0 | 3.4 | 9.5 | 3.6 |
| +4 | 4.7 | 6.5 | 0.0 | 12.7 | 10.1 | 6.5 | 0.0 | 3.4 | 9.5 | 3.6 |
| +5 | 6.0 | 8.5 | 0.0 | 12.7 | 11.4 | 8.5 | 0.0 | 4.7 | 9.5 | 3.6 |
| +8 | 8.7 | 12.5 | 0.0 | 14.1 | 11.4 | 17.5 | 0.0 | 4.7 | 10.1 | 4.2 |
| +10 | 10.1 | 13.5 | 0.0 | 15.4 | 11.4 | 23.5 | 0.0 | 4.7 | 10.1 | 4.2 |

## What the probe reads at the +3 C pull (77 min), by where its tip is

| tip | reads, C | over the coldest meat, C |
| --- | --- | --- |
| mid-thickness, against the bone | 50.8 | 0.1 |
| mid-thickness, 10 mm from the bone | 50.8 | 0.0 |
| mid-thickness, mid-lobe (28 mm from the bone) | 52.1 | 1.4 |
| mid-thickness, 10 mm in from the open edge | 55.1 | 4.4 |
| 5 mm off mid-thickness, 10 mm from the bone | 51.1 | 0.4 |
| 10 mm off mid-thickness, 10 mm from the bone | 51.8 | 1.0 |

## Edge rib, hot then pull

Same finish and all-meat criterion as the central rib. Maximum absolute time error 1.73913%.

| boost C | ADI min | planner min | % off | cold pull C | finish cold C | lowest peak C | over line % | over section % | gray line % | gray section % |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.0 | 134.17 | 136.5 | 1.7 | 52.94 | 44.14 | 54.0 | 39.47 | 41.28 | 13.16 | 13.16 |
| 1.0 | 103.5 | 104.83 | 1.3 | 51.54 | 43.96 | 54.0 | 39.47 | 41.17 | 13.16 | 13.18 |
| 2.0 | 93.83 | 94.83 | 1.1 | 51.14 | 44.14 | 54.01 | 39.47 | 43.56 | 13.16 | 13.28 |
| 3.0 | 86.5 | 87.33 | 1.0 | 50.75 | 44.31 | 54.02 | 39.47 | 48.74 | 13.16 | 14.03 |
| 5.0 | 75.67 | 76.33 | 0.9 | 49.96 | 44.66 | 54.02 | 39.47 | 55.67 | 13.16 | 16.0 |
| 8.0 | 64.67 | 65.17 | 0.8 | 48.79 | 45.2 | 54.03 | 44.74 | 64.47 | 18.42 | 19.43 |
| 10.0 | 59.17 | 59.67 | 0.8 | 48.0 | 45.49 | 54.02 | 44.74 | 67.67 | 18.42 | 20.77 |

## Classic pull time, mid-range marrow

Maximum absolute errors middle 2.24719%, edge 3.93836%. Centered and edge ribs span the thickness. These are fit and qualification cases, not measured cooks.

| thickness mm | width x length mm | rib mm | position | effective mm | planner min | ADI min | % off |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 51 | 140 x 180 | 28 | middle | 98.0 | 155.0 | 155.33 | -0.2 |
| 51 | 140 x 180 | 28 | edge | 140 | 173.17 | 172.0 | 0.7 |
| 51 | 140 x 180 | 15 | middle | 106.37 | 160.0 | 161.83 | -1.1 |
| 51 | 140 x 180 | 15 | edge | 140 | 173.17 | 173.17 | 0.0 |
| 51 | 140 x 180 | 40 | middle | 90.63 | 149.83 | 149.5 | 0.2 |
| 51 | 140 x 180 | 40 | edge | 140 | 173.17 | 169.83 | 2.0 |
| 38 | 140 x 180 | 28 | middle | 90.38 | 97.33 | 96.33 | 1.0 |
| 38 | 140 x 180 | 28 | edge | 140 | 106.5 | 105.83 | 0.6 |
| 38 | 110 x 150 | 15 | middle | 80.39 | 92.67 | 92.83 | -0.2 |
| 38 | 110 x 150 | 15 | edge | 110 | 101.17 | 100.83 | 0.3 |
| 51 | 180 x 140 | 28 | middle | 122.26 | 160.83 | 160.67 | 0.1 |
| 51 | 180 x 140 | 28 | edge | 180 | 173.17 | 172.67 | 0.3 |
| 64 | 150 x 200 | 28 | middle | 109.21 | 224.83 | 228.83 | -1.7 |
| 64 | 150 x 200 | 28 | edge | 150 | 253.5 | 252.83 | 0.3 |
| 25 | 120 x 160 | 15 | middle | 75.75 | 47.67 | 47.33 | 0.7 |
| 25 | 120 x 160 | 15 | edge | 120 | 50.5 | 50.5 | 0.0 |
| 25 | 120 x 160 | 40 | middle | 63.0 | 45.5 | 44.5 | 2.2 |
| 25 | 120 x 160 | 40 | edge | 120 | 50.5 | 49.67 | 1.7 |
| 64 | 110 x 150 | 40 | middle | 75.67 | 172.17 | 174.33 | -1.2 |
| 64 | 110 x 150 | 40 | edge | 110 | 214.17 | 206.83 | 3.5 |
| 64 | 110 x 150 | 15 | middle | 93.35 | 197.17 | 197.0 | 0.1 |
| 64 | 110 x 150 | 15 | edge | 110 | 214.17 | 215.17 | -0.5 |
| 38 | 110 x 150 | 40 | middle | 64.58 | 84.33 | 83.67 | 0.8 |
| 38 | 110 x 150 | 40 | edge | 110 | 101.17 | 97.33 | 3.9 |
| 25 | 110 x 150 | 28 | middle | 64.09 | 45.83 | 44.83 | 2.2 |
| 25 | 110 x 150 | 28 | edge | 110 | 50.17 | 49.67 | 1.0 |
| 64 | 180 x 200 | 40 | middle | 120.54 | 235.0 | 237.33 | -1.0 |
| 64 | 180 x 200 | 40 | edge | 180 | 265.17 | 263.0 | 0.8 |
| 38 | 110 x 150 | 8 | middle | 84.58 | 94.17 | 95.33 | -1.2 |
| 38 | 110 x 150 | 8 | edge | 110 | 101.17 | 101.17 | 0.0 |

## Material uncertainty for a centered rib

Marrow k from 0.22 to 0.42 W/m K and solid bone are sensitivity cases. The planner has no material selector.

| thickness mm | width x length mm | rib mm | low k min | % off | high k min | % off | solid cortical min | % off |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 51 | 140 x 180 | 28 | 165.0 | -6.1 | 149.17 | 3.9 | 145.5 | 6.5 |
| 51 | 140 x 180 | 15 | 166.33 | -3.8 | 158.17 | 1.2 | 155.83 | 2.7 |
| 51 | 140 x 180 | 40 | 163.0 | -8.1 | 141.17 | 6.1 | 136.83 | 9.5 |
| 38 | 140 x 180 | 28 | 101.83 | -4.4 | 93.33 | 4.3 | 91.83 | 6.0 |
| 38 | 110 x 150 | 15 | 96.0 | -3.5 | 90.5 | 2.4 | 89.17 | 3.9 |
| 51 | 180 x 140 | 28 | 168.0 | -4.3 | 156.33 | 2.9 | 153.83 | 4.6 |
| 64 | 150 x 200 | 28 | 241.67 | -7.0 | 219.33 | 2.5 | 213.67 | 5.2 |
| 25 | 120 x 160 | 15 | 48.33 | -1.4 | 46.83 | 1.8 | 46.5 | 2.5 |

