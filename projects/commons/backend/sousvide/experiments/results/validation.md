# Validation against measured cooks

15 datasets in data/: 5 with a bath log, 10 with sear or rest readings. See [source quality and assumptions](../data/SOURCES.md).

v2 uses the logged pan temperature or assumes 215 C, contact h 140 and separate air-exposed faces. Both versions share sealed-bath conduction. v1 compresses two face contacts into one symmetric sear in 1D. v2 uses the actual flip clock in both solvers.

The v1 sear uses h 400 toward 100 C. Rest defaults to air at 22 C with h 10. No source provides a timed series adequate to validate the rest peak. Long raw pan sears and single readings with unknown timing give limited evidence for a short post-bath sear.

## Values the sources do not give

| dataset | assumed in the header |
| --- | --- |
| rest_stefan2020_fillet40_chilled | start_c, weight_g, air_c |
| sear_stefan2020_fillet40_bath50 | start_c, weight_g, air_c |
| sear_stefan2020_ribeye20_bath47 | start_c, weight_g, air_c |
| sear_stefan2020_ribeye20_bath52 | start_c, air_c |
| sear_stefan2020_ribeye20_chilled | start_c, air_c |

## Sealed bath, identical v1 and v2 scores

0 of 5 sources meet both targets. Alpha 1.2e-07 m²/s, k 0.46, h_bath 400. The model uses logged water temperatures when available. Bias is model minus measured. The time is to the bath target minus 1 C, or to the highest logged core when the log stops before that; n/a means the model had not got there in 4 times the logged bath.

| dataset | mm | readings | RMSE C | MAE C | bias C | time to reach C | measured min | model min | time off % | RMS <= 1.5 and time within 10 % |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bath_akmal_brisket | 25 x 30 x 100 | 41 | 5.91 | 4.08 | -4.07 | 70.0 | 20.8 | 28.7 | 38.0 | FAIL |
| bath_devane_striploin | 25.4 | 54 | 7.13 | 5.32 | -5.32 | 71.5 | 31.0 | 45.7 | 47.3 | FAIL |
| bath_fareh_eye_round | 60 x 60 x 100 | 27 | 4.49 | 3.29 | -3.29 | 59.0 | 95.0 | 110.8 | 16.7 | FAIL |
| bath_ishiwatari_round | 57.4 x 71 x 107 | 13 | 7.68 | 7.03 | -7.03 | 58.0 (log stops short of bath - 1) | 39.7 | 46.7 | 17.7 | FAIL |
| bath_logsdon_steak | 63.5 | 18 | 0.54 | 0.46 | -0.06 | 54.0 | 220.4 | 251.2 | 14.0 | FAIL |

## The bath coefficient, tested directly

Nothing fitted: the same scoring with h_bath and alpha set by hand. h 1e4 is a surface at bath temperature.

| alpha 1e-7 m2/s | h_bath | bath_akmal_brisket: RMS C / time off % | bath_devane_striploin: RMS C / time off % | bath_fareh_eye_round: RMS C / time off % | bath_ishiwatari_round: RMS C / time off % | bath_logsdon_steak: RMS C / time off % | passes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1.20 | 95 | 12.79 / 104.1 | 12.87 / 125.6 | 7.75 / 41.1 | 12.17 / 41.1 | 2.77 / 39.9 | 0 of 5 |
| 1.20 | 200 | 8.32 / 58.5 | 9.11 / 71.1 | 5.57 / 24.2 | 9.29 / 25.2 | 0.94 / 21.9 | 0 of 5 |
| 1.20 | 400 | 5.91 / 38.0 | 7.13 / 47.3 | 4.49 / 16.7 | 7.68 / 17.7 | 0.54 / 14.0 | 0 of 5 |
| 1.20 | 1000 | 4.30 / 25.9 | 5.83 / 33.4 | 3.82 / 12.2 | 6.61 / 13.1 | 0.80 / 9.3 | 1 of 5 |
| 1.20 | 10000 | 3.26 / 18.7 | 5.01 / 25.3 | 3.40 / 9.6 | 5.93 / 10.3 | 1.03 / 6.5 | 1 of 5 |
| 1.44 | 95 | 9.06 / 70.2 | 10.07 / 88.2 | 4.46 / 18.3 | 7.41 / 17.6 | 0.57 / 16.6 | 0 of 5 |
| 1.44 | 200 | 4.87 / 32.2 | 6.53 / 42.8 | 2.60 / 4.6 | 4.46 / 4.3 | 1.50 / 1.6 | 0 of 5 |
| 1.44 | 400 | 2.64 / 15.2 | 4.69 / 22.9 | 1.84 / -1.5 | 3.12 / -1.9 | 2.13 / -5.0 | 0 of 5 |
| 1.44 | 1000 | 1.17 / 5.0 | 3.50 / 11.4 | 1.53 / -5.2 | 2.54 / -5.7 | 2.49 / -8.9 | 1 of 5 |
| 1.44 | 10000 | 0.35 / -0.9 | 2.75 / 4.6 | 1.45 / -7.5 | 2.41 / -8.0 | 2.70 / -11.2 | 2 of 5 |

## Sear and rest

Rise is relative to the core at pull. Signed error uses the logged times, or distance to the range over the scheduled rest for an untimed reading. Pass requires absolute rise error ≤1.5 C and, with three or more rest readings, peak time error ≤5 min. A pass on an untimed range is weak evidence. The development gate halves both 19 and 26 mm done absolute errors for each solver and requires 19 mm veryrare within 1.5 C. The 2D section omits length.

| dataset | solver | model | readings | measured rise C | model rise C | rise error C | RMSE C | MAE C | bias C | model peak rise C | model peak min after pull | peak error min | result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rest_stefan2020_fillet40_chilled | 1D | v1 | 1 | 36.0 | 2.956 | -33.044 | 33.04 | 33.04 | -33.04 | 3.0 | 7.0 | n/a | FAIL |
| rest_stefan2020_fillet40_chilled | 1D | v2 | 1 | 36.0 | 3.664 | -32.336 | 32.34 | 32.34 | -32.34 | 3.7 | 7.0 | n/a | FAIL |
| rest_stefan2020_fillet40_chilled | 2D | v1 | 1 | 36.0 | 3.470 | -32.530 | 32.53 | 32.53 | -32.53 | 3.5 | 7.0 | n/a | FAIL |
| rest_stefan2020_fillet40_chilled | 2D | v2 | 1 | 36.0 | 3.665 | -32.335 | 32.34 | 32.34 | -32.34 | 3.7 | 7.0 | n/a | FAIL |
| sear_moya2021_19mm_done | 1D | v1 | 13 | 38.0 | 22.082 | -15.918 | 12.49 | 11.07 | -11.07 | 22.1 | 7.0 | n/a | FAIL |
| sear_moya2021_19mm_done | 1D | v2 | 13 | 38.0 | 38.737 | 0.737 | 1.97 | 1.67 | -1.46 | 38.7 | 7.0 | n/a | pass |
| sear_moya2021_19mm_done | 2D | v1 | 13 | 38.0 | 26.861 | -11.139 | 8.75 | 7.49 | -7.49 | 26.9 | 7.0 | n/a | FAIL |
| sear_moya2021_19mm_done | 2D | v2 | 13 | 38.0 | 37.710 | -0.290 | 2.21 | 1.84 | -1.84 | 37.7 | 7.0 | n/a | pass |
| sear_moya2021_19mm_medium | 1D | v1 | 9 | 23.7 | 12.890 | -10.810 | 7.19 | 5.61 | -5.50 | 12.9 | 5.0 | n/a | FAIL |
| sear_moya2021_19mm_medium | 1D | v2 | 9 | 23.7 | 25.747 | 2.047 | 0.82 | 0.62 | 0.22 | 25.7 | 5.0 | n/a | FAIL |
| sear_moya2021_19mm_medium | 2D | v1 | 9 | 23.7 | 18.842 | -4.858 | 3.35 | 2.48 | -2.27 | 18.8 | 5.0 | n/a | FAIL |
| sear_moya2021_19mm_medium | 2D | v2 | 9 | 23.7 | 25.325 | 1.625 | 0.73 | 0.58 | 0.11 | 25.3 | 5.0 | n/a | FAIL |
| sear_moya2021_19mm_veryrare | 1D | v1 | 5 | 10.0 | 4.085 | -5.915 | 3.47 | 2.50 | -2.49 | 4.1 | 3.0 | n/a | FAIL |
| sear_moya2021_19mm_veryrare | 1D | v2 | 5 | 10.0 | 10.887 | 0.887 | 0.55 | 0.47 | 0.47 | 10.9 | 3.0 | n/a | pass |
| sear_moya2021_19mm_veryrare | 2D | v1 | 5 | 10.0 | 9.188 | -0.812 | 0.45 | 0.36 | -0.17 | 9.2 | 3.0 | n/a | pass |
| sear_moya2021_19mm_veryrare | 2D | v2 | 5 | 10.0 | 10.832 | 0.832 | 0.53 | 0.45 | 0.45 | 10.8 | 3.0 | n/a | pass |
| sear_moya2021_26mm_done | 1D | v1 | 10 | 39.3 | 20.888 | -18.412 | 12.71 | 10.63 | -10.53 | 20.9 | 12.0 | n/a | FAIL |
| sear_moya2021_26mm_done | 1D | v2 | 10 | 39.3 | 39.589 | 0.289 | 1.91 | 1.48 | -1.32 | 39.6 | 12.0 | n/a | pass |
| sear_moya2021_26mm_done | 2D | v1 | 10 | 39.3 | 25.667 | -13.633 | 9.08 | 7.38 | -7.28 | 25.7 | 12.0 | n/a | FAIL |
| sear_moya2021_26mm_done | 2D | v2 | 10 | 39.3 | 37.043 | -2.257 | 2.62 | 2.34 | -2.24 | 37.0 | 12.0 | n/a | FAIL |
| sear_stefan2020_fillet40_bath50 | 1D | v1 | 1 | 2.0 | 0.001 to 0.518 | -1.496 | n/a | n/a | n/a | 0.5 | 5.0 | n/a | pass |
| sear_stefan2020_fillet40_bath50 | 1D | v2 | 1 | 2.0 | 0.009 to 0.789 | -1.224 | n/a | n/a | n/a | 0.8 | 5.0 | n/a | pass |
| sear_stefan2020_fillet40_bath50 | 2D | v1 | 1 | 2.0 | 0.008 to 0.736 | -1.277 | n/a | n/a | n/a | 0.7 | 5.0 | n/a | pass |
| sear_stefan2020_fillet40_bath50 | 2D | v2 | 1 | 2.0 | 0.009 to 0.785 | -1.229 | n/a | n/a | n/a | 0.8 | 5.0 | n/a | pass |
| sear_stefan2020_ribeye20_bath47 | 1D | v1 | 1 | 13.0 | 0.504 to 8.669 | -4.331 | n/a | n/a | n/a | 8.7 | 5.0 | n/a | FAIL |
| sear_stefan2020_ribeye20_bath47 | 1D | v2 | 1 | 13.0 | 2.624 to 8.169 | -4.831 | n/a | n/a | n/a | 8.2 | 4.6 | n/a | FAIL |
| sear_stefan2020_ribeye20_bath47 | 2D | v1 | 1 | 13.0 | 2.278 to 8.807 | -4.193 | n/a | n/a | n/a | 8.8 | 5.0 | n/a | FAIL |
| sear_stefan2020_ribeye20_bath47 | 2D | v2 | 1 | 13.0 | 2.624 to 8.169 | -4.831 | n/a | n/a | n/a | 8.2 | 4.6 | n/a | FAIL |
| sear_stefan2020_ribeye20_bath52 | 1D | v1 | 1 | 8.0 | 0.456 to 7.738 | -0.262 | n/a | n/a | n/a | 7.7 | 5.0 | n/a | pass |
| sear_stefan2020_ribeye20_bath52 | 1D | v2 | 1 | 8.0 | 2.351 to 7.051 | -0.949 | n/a | n/a | n/a | 7.1 | 4.3 | n/a | pass |
| sear_stefan2020_ribeye20_bath52 | 2D | v1 | 1 | 8.0 | 2.044 to 7.791 | -0.209 | n/a | n/a | n/a | 7.8 | 5.0 | n/a | pass |
| sear_stefan2020_ribeye20_bath52 | 2D | v2 | 1 | 8.0 | 2.351 to 7.051 | -0.949 | n/a | n/a | n/a | 7.1 | 4.3 | n/a | pass |
| sear_stefan2020_ribeye20_chilled | 1D | v1 | 1 | 40.0 | 0.903 to 16.489 | -23.511 | n/a | n/a | n/a | 16.5 | 5.0 | n/a | FAIL |
| sear_stefan2020_ribeye20_chilled | 1D | v2 | 1 | 40.0 | 4.659 to 18.100 | -21.900 | n/a | n/a | n/a | 18.1 | 5.0 | n/a | FAIL |
| sear_stefan2020_ribeye20_chilled | 2D | v1 | 1 | 40.0 | 4.242 to 17.340 | -22.660 | n/a | n/a | n/a | 17.3 | 5.0 | n/a | FAIL |
| sear_stefan2020_ribeye20_chilled | 2D | v2 | 1 | 40.0 | 4.659 to 18.100 | -21.900 | n/a | n/a | n/a | 18.1 | 5.0 | n/a | FAIL |

## Questionable Moya 34 mm trace

The 34 mm curve flattens while still heating, suggesting probe or orientation uncertainty. Excluded from the gate and aggregate errors.

| dataset | solver | model | readings | measured rise C | model rise C | rise error C | RMSE C | MAE C | bias C | model peak rise C | model peak min after pull | peak error min | result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| sear_moya2021_34mm_done | 1D | v1 | 9 | 39.4 | 9.715 | -29.685 | 21.49 | 18.05 | -18.05 | 9.7 | 12.8 | n/a | FAIL |
| sear_moya2021_34mm_done | 1D | v2 | 9 | 39.4 | 25.005 | -14.395 | 13.17 | 11.42 | -11.42 | 25.0 | 12.8 | n/a | FAIL |
| sear_moya2021_34mm_done | 2D | v1 | 9 | 39.4 | 15.661 | -23.739 | 17.63 | 14.91 | -14.91 | 15.7 | 12.8 | n/a | FAIL |
| sear_moya2021_34mm_done | 2D | v2 | 9 | 39.4 | 22.484 | -16.916 | 14.18 | 12.23 | -12.23 | 22.5 | 12.8 | n/a | FAIL |

## v1 sear boundary sensitivity

Rise error in C (model minus measured). The last row varies diffusivity.

| sear (as cooked) | rest_stefan2020_fillet40_chilled | sear_moya2021_19mm_done | sear_moya2021_19mm_medium | sear_moya2021_19mm_veryrare | sear_moya2021_26mm_done | sear_stefan2020_fillet40_bath50 | sear_stefan2020_ribeye20_bath47 | sear_stefan2020_ribeye20_bath52 | sear_stefan2020_ribeye20_chilled | RMS of the errors |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| shipped: h 400 to 100 C | -32.5 | -11.1 | -4.9 | -0.8 | -13.6 | -1.3 | -4.2 | -0.2 | -22.7 | 14.6 |
| h 800 to 100 C | -31.9 | -8.3 | -2.5 | 0.7 | -11.5 | -1.1 | -2.4 | 0.0 | -19.5 | 13.4 |
| h 100000 to 100 C | -31.0 | -4.9 | 0.5 | 2.7 | -9.0 | -0.9 | -0.1 | 0.0 | -15.4 | 12.1 |
| h 400 to 125 C | -31.6 | -2.8 | 1.0 | 2.0 | -5.8 | -0.9 | 0.0 | 0.0 | -18.2 | 12.4 |
| h 400 to 150 C | -30.7 | 5.5 | 6.8 | 4.9 | 2.1 | -0.5 | 0.0 | 0.0 | -13.8 | 11.7 |
| h 400 to 200 C | -29.0 | 22.1 | 18.5 | 10.6 | 17.8 | 0.0 | 0.0 | 0.0 | -4.9 | 15.4 |
| h 120 to 215 C (Moya et al. contact, no evaporation) | -31.7 | 6.4 | 5.9 | 3.3 | 5.7 | -0.7 | 0.0 | 0.0 | -18.5 | 12.8 |
| h 400 to 100 C, alpha 1.44e-07 | -30.8 | -6.5 | -0.6 | 2.2 | -9.2 | -0.7 | -2.7 | 0.0 | -19.4 | 12.8 |

## Single-source transfer

1 of 16 transfers meet both targets. Fit one constant-bath log with calibrate.fit, then score each other source separately. The fit keeps h only when identifiable.

| trained on | tested on | train RMSE before C | after C | alpha 1e-7 m²/s | h_bath | RMSE C | MAE C | bias C | threshold C | measured min | model min | time off % | result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bath_akmal_brisket | bath_devane_striploin | 5.91 | 0.29 | 1.686 | 400.0 | 2.75 | 1.81 | -1.68 | 71.5 | 31.0 | 32.6 | 5.2 | FAIL |
| bath_akmal_brisket | bath_fareh_eye_round | 5.91 | 0.29 | 1.686 | 400.0 | 1.98 | 1.59 | 1.05 | 59.0 | 95.0 | 79.9 | -15.9 | FAIL |
| bath_akmal_brisket | bath_ishiwatari_round | 5.91 | 0.29 | 1.686 | 400.0 | 3.69 | 3.09 | 1.82 | 58.0 | 39.7 | 33.3 | -16.2 | FAIL |
| bath_akmal_brisket | bath_logsdon_steak | 5.91 | 0.29 | 1.686 | 400.0 | 3.37 | 2.90 | 2.89 | 54.0 | 220.4 | 178.9 | -18.8 | FAIL |
| bath_devane_striploin | bath_akmal_brisket | 7.13 | 0.50 | 2.139 | 400.0 | 3.59 | 2.30 | 2.30 | 70.0 | 20.8 | 16.2 | -22.2 | FAIL |
| bath_devane_striploin | bath_fareh_eye_round | 7.13 | 0.50 | 2.139 | 400.0 | 4.91 | 3.56 | 3.37 | 59.0 | 95.0 | 61.4 | -35.4 | FAIL |
| bath_devane_striploin | bath_ishiwatari_round | 7.13 | 0.50 | 2.139 | 400.0 | 10.16 | 8.60 | 8.30 | 58.0 | 39.7 | 26.2 | -33.9 | FAIL |
| bath_devane_striploin | bath_logsdon_steak | 7.13 | 0.50 | 2.139 | 400.0 | 4.59 | 3.96 | 3.95 | 54.0 | 220.4 | 141.1 | -36.0 | FAIL |
| bath_ishiwatari_round | bath_akmal_brisket | 7.68 | 2.42 | 1.537 | 400.0 | 1.54 | 0.94 | -0.89 | 70.0 | 20.8 | 22.4 | 7.9 | FAIL |
| bath_ishiwatari_round | bath_devane_striploin | 7.68 | 2.42 | 1.537 | 400.0 | 3.87 | 2.62 | -2.56 | 71.5 | 31.0 | 35.7 | 15.2 | FAIL |
| bath_ishiwatari_round | bath_fareh_eye_round | 7.68 | 2.42 | 1.537 | 400.0 | 1.45 | 1.04 | 0.00 | 59.0 | 95.0 | 88.0 | -7.3 | pass |
| bath_ishiwatari_round | bath_logsdon_steak | 7.68 | 2.42 | 1.537 | 400.0 | 2.69 | 2.28 | 2.27 | 54.0 | 220.4 | 196.2 | -11.0 | FAIL |
| bath_logsdon_steak | bath_akmal_brisket | 0.54 | 0.53 | 1.191 | 400.0 | 6.05 | 4.19 | -4.17 | 70.0 | 20.8 | 28.9 | 39.0 | FAIL |
| bath_logsdon_steak | bath_devane_striploin | 0.54 | 0.53 | 1.191 | 400.0 | 7.23 | 5.41 | -5.41 | 71.5 | 31.0 | 46.0 | 48.4 | FAIL |
| bath_logsdon_steak | bath_fareh_eye_round | 0.54 | 0.53 | 1.191 | 400.0 | 4.62 | 3.40 | -3.40 | 59.0 | 95.0 | 111.6 | 17.5 | FAIL |
| bath_logsdon_steak | bath_ishiwatari_round | 0.54 | 0.53 | 1.191 | 400.0 | 7.88 | 7.21 | -7.21 | 58.0 | 39.7 | 47.1 | 18.6 | FAIL |

## Leave-one-source-out

1 of 4 held-out sources meet both targets. For each constant-bath source, calibrate.fit_cooks fits alpha on the other 3 sources with h fixed at 400. Only the excluded log is scored.

| tested on | training sources | alpha 1e-7 m²/s | h_bath | RMSE C | MAE C | bias C | threshold C | measured min | model min | time off % | result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bath_akmal_brisket | 3 | 1.707 | 400.0 | 0.35 | 0.25 | 0.23 | 70.0 | 20.8 | 20.2 | -2.7 | pass |
| bath_devane_striploin | 3 | 1.580 | 400.0 | 3.53 | 2.37 | -2.29 | 71.5 | 31.0 | 34.8 | 12.2 | FAIL |
| bath_ishiwatari_round | 3 | 1.818 | 400.0 | 5.60 | 4.65 | 3.88 | 58.0 | 39.7 | 30.9 | -22.2 | FAIL |
| bath_logsdon_steak | 3 | 1.723 | 400.0 | 3.51 | 3.02 | 3.01 | 54.0 | 220.4 | 175.1 | -20.5 | FAIL |

## Varying-bath transfer

Fit all constant-bath sources together. The varying bath is only used for testing.

| tested on | training sources | alpha 1e-7 m²/s | h_bath | RMSE C | MAE C | bias C | threshold C | measured min | model min | time off % | result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bath_fareh_eye_round | 4 | 1.700 | 400.0 | 2.06 | 1.65 | 1.14 | 59.0 | 95.0 | 79.1 | -16.7 | FAIL |

## Evidence needed before changing the default

v1 remains the default. Moya is development data from raw strips. Stefan gives sparse or untimed endpoints. We have no independent, synchronized oven, pan and rest series that locates the carryover peak. Recipe times and simulated dry rests are sanity checks only.

1. Freeze both versions before collecting held-out cooks. Use at least three independent pieces per condition. Include 19, 26 and 50 mm steaks from a bath and a low oven, and a 140 mm roast in a 225, 325 and 450 F oven. Include a no-sear control, single-flip 45 and 60 s per side finishes, and a repeated-flip finish.
2. Record cut, shape, three dimensions in mm, bone and fat thickness, weights in g before cooking, at pull and after rest, initial core, pat drying, bag removal, oil, contact pressure, rack or plate, cover, fan, room temperature and relative humidity. Calibrate probes together and record uncertainty. Photograph tip locations, verify the centre within 1 mm after cutting and flag displaced probes.
3. On one monotonic clock sample core, both face temperatures, bath or oven air at rack height and pan surface in C every second. Start before heating. Timestamp pull, transfers, each face contact and release, flips, and rest start to the second. Continue through at least ten minutes of falling core. Retain raw traces and record gaps.
4. Export one CSV per cook with elapsed seconds, phase, contacting face, core, faces, medium, pan and ambient temperatures, plus metadata and the event log. With no refit, publish paired timing, core RMSE, surface error, rise and peak-time errors by condition. Require better hot-oven timing and surface error, no low-oven regression, core RMSE ≤1.5 C, time within 10%, rise within 1.5 C and peak within 5 min before promotion. Keep questionable traces separate.
