# Cut and fat

Bath h = 400, pan h = 400 at 100 C, air h = 10 at 22 C (W/m² K). Meat k = 0.46 W/m K, alpha = 1.2e-07 m²/s. Start 5 C unless varied.

Percentages above target + 2 C and gray (> 65 C) use peak temperatures by edible volume, including fat and excluding bone. Line refers to the thickness at the center of the meat or first lobe.

## One external fat cap within the measured thickness

Positive z points to fat. Both faces see pan for 45 s, then 600 s rest. The optional slab cap approximation fits classic pull times only. Maximum error 1.93798%. Temperatures and shares here come from the asymmetric solve.

| thickness mm | width mm | top cap mm | classic min | bare model % off | cap model min | % off | cold z mm | peak there C | over line % | over section % | gray line % | gray section % |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 38 | 110 | 0 | 103.17 | -0.2 | 103.0 | -0.2 | 0.0 | 56.31 | 65.79 | 63.11 | 18.42 | 18.28 |
| 38 | 110 | 4 | 119.67 | -13.9 | 118.33 | -1.1 | 2.0 | 55.64 | 55.26 | 53.68 | 18.42 | 18.23 |
| 38 | 110 | 6 | 124.0 | -16.9 | 122.17 | -1.5 | 2.0 | 55.66 | 55.26 | 53.54 | 18.42 | 18.28 |
| 38 | 110 | 8 | 125.67 | -18.0 | 123.5 | -1.7 | 3.0 | 55.62 | 55.26 | 53.23 | 18.42 | 18.28 |
| 51 | 140 | 0 | 178.33 | 0.0 | 178.33 | 0.0 | 0.0 | 55.07 | 50.0 | 47.48 | 13.16 | 13.16 |
| 51 | 140 | 4 | 201.83 | -11.6 | 199.5 | -1.2 | 2.69 | 54.81 | 42.06 | 40.86 | 13.11 | 13.1 |
| 51 | 140 | 6 | 209.83 | -15.0 | 206.33 | -1.7 | 2.6 | 54.82 | 43.14 | 41.23 | 13.93 | 13.87 |
| 51 | 140 | 8 | 215.0 | -17.1 | 210.83 | -1.9 | 2.69 | 54.81 | 42.01 | 40.35 | 13.11 | 13.1 |

## alpha and k, the canonical bone-in ribeye

Past target is out of the bath, no sear. The gray band follows a 45 s sear.

| alpha, 1e-7 m2/s | k W/m K | classic min | % vs default | pull +3 C min | % vs default | past target at +5 C, mm | gray band mm |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0.90 | 0.37 | 204 | 31.4 | 105 | 36.7 | 6.2 | 3.6 |
| 0.90 | 0.46 | 206 | 33.2 | 106 | 37.8 | 6.2 | 2.9 |
| 0.90 | 0.51 | 208 | 34.3 | 106 | 38.7 | 5.6 | 2.9 |
| 1.07 | 0.37 | 171 | 10.5 | 86 | 12.8 | 6.2 | 3.6 |
| 1.07 | 0.46 | 174 | 12.2 | 87 | 13.7 | 6.2 | 3.6 |
| 1.07 | 0.51 | 175 | 13.0 | 88 | 14.3 | 6.2 | 2.9 |
| 1.20 | 0.37 | 153 | -1.4 | 76 | -0.7 | 6.2 | 3.6 |
| 1.20 | 0.46 | 155 | 0.0 | 77 | 0.0 | 6.2 | 3.6 |
| 1.20 | 0.51 | 156 | 0.8 | 77 | 0.4 | 6.2 | 3.6 |
| 1.44 | 0.37 | 127 | -17.8 | 62 | -19.3 | 6.2 | 4.2 |
| 1.44 | 0.46 | 129 | -16.7 | 62 | -18.7 | 6.2 | 3.6 |
| 1.44 | 0.51 | 130 | -15.9 | 63 | -18.3 | 5.6 | 3.6 |

## alpha and k, a 38 mm slab

Past target is out of the bath, no sear. The gray band follows a 45 s sear.

| alpha, 1e-7 m2/s | k W/m K | classic min | % vs default | pull +3 C min | % vs default | past target at +5 C, mm | gray band mm |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0.90 | 0.37 | 144 | 30.2 | 68 | 37.2 | 5.1 | 3.2 |
| 0.90 | 0.46 | 148 | 33.0 | 69 | 40.2 | 4.6 | 2.7 |
| 0.90 | 0.51 | 150 | 34.7 | 70 | 41.9 | 4.6 | 2.7 |
| 1.07 | 0.37 | 122 | 9.6 | 55 | 12.2 | 5.1 | 3.2 |
| 1.07 | 0.46 | 124 | 12.0 | 56 | 14.5 | 4.6 | 3.2 |
| 1.07 | 0.51 | 126 | 13.4 | 57 | 15.9 | 4.6 | 3.2 |
| 1.20 | 0.37 | 108 | -2.3 | 48 | -2.0 | 5.1 | 3.7 |
| 1.20 | 0.46 | 111 | 0.0 | 49 | 0.0 | 4.6 | 3.2 |
| 1.20 | 0.51 | 112 | 1.2 | 50 | 1.4 | 4.6 | 3.2 |
| 1.44 | 0.37 | 90 | -18.5 | 39 | -21.3 | 5.1 | 3.7 |
| 1.44 | 0.46 | 92 | -16.7 | 40 | -19.6 | 4.6 | 3.7 |
| 1.44 | 0.51 | 94 | -15.6 | 40 | -18.6 | 4.6 | 3.7 |

## What moves the time, canonical ribeye

| change | classic min | % | pull +3 C min | % |
| --- | --- | --- | --- | --- |
| as measured | 155 | 0.0 | 77 | 0.0 |
| alpha 1.07e-7 (low end for marbled lean) | 174 | 12.2 | 87 | 13.7 |
| alpha 1.44e-7 (high end) | 129 | -16.7 | 62 | -18.7 |
| k 0.37 | 153 | -1.4 | 76 | -0.7 |
| k 0.51 | 156 | 0.8 | 77 | 0.4 |
| thickness 49 mm (-2) | 146 | -5.6 | 72 | -6.5 |
| thickness 53 mm (+2) | 164 | 5.6 | 82 | 6.3 |
| thickness 46 mm (a 1.8 in steak sold as 2 in) | 133 | -14.2 | 64 | -16.5 |
| width 130 mm (-10) | 151 | -2.8 | 74 | -3.5 |
| width 150 mm (+10) | 160 | 2.9 | 79 | 3.5 |
| width and length unknown (slab) | 194 | 25.1 | 95 | 23.7 |
| bone ignored | 173 | 11.7 | 87 | 13.9 |
| start 2 C | 157 | 1.2 | 78 | 2.2 |
| start 10 C | 152 | -2.0 | 74 | -4.1 |
| bath h 60 (weak circulation) | 220 | 41.7 | 114 | 48.0 |
| bath h 200 | 166 | 7.3 | 83 | 8.5 |

