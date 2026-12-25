# Recorded results

Written by `node report.mjs` from the raw samples in this directory. Do not edit by hand.
Times are microseconds unless a column says otherwise. Noise compares an arm with itself.
The [verdicts](#verdicts) are at the end. Tables of a rejected session are kept as a record and
support no comparison between the engines.

## node, session s1

node 24.22.2, Cedar 4.15.0, Apple M1 Max, 32 GiB, Darwin 27.2.0 arm64.
Rolebook `46664d01938442440513ddc528a6609469e6aa16`, `src` tree `b7b3b4f42d5a4d6c8efb2fe9e99ae5e44c037f59`.
21 pairs. Before: 0.0% idle CPU, load 591.57 on 10 CPUs. After: 0.0% idle CPU, load 736.96 on 10 CPUs.
Idle host: **no, session rejected**.

| Lane | Variant | Run p50 (noise) | Run p95 (noise) | Request p50 (noise) | Request p95 (noise) |
| --- | --- | --- | --- | --- | --- |
| base/fresh | cedar-unvalidated | 113.7 (0.7%) | 2252.1 (8.0%) | 48.4 (0.2%) | 109.8 (66.2%) |
| base/fresh | cedar-validated | 59.7 (28.2%) | 1966.6 (79.7%) | 55.3 (0.0%) | 73.4 (38.8%) |
| base/fresh | rolebook-constructor | 28.8 (26.0%) | 2332.2 (35.1%) | 27.5 (1.4%) | 101.2 (28.4%) |
| base/fresh | rolebook-ordinary | 32.0 (6.7%) | 1722.8 (101.8%) | 22.0 (0.0%) | 76.7 (19.2%) |
| base/repeated | cedar-unvalidated | 46.3 (0.2%) | 750.5 (90.3%) | 46.7 (0.2%) | 130.3 (9.2%) |
| base/repeated | cedar-validated | 55.0 (3.3%) | 535.1 (58.2%) | 53.5 (0.4%) | 79.2 (90.0%) |
| base/repeated | rolebook-constructor | 16.2 (5.7%) | 1458.0 (80.6%) | 14.5 (0.7%) | 53.8 (8.6%) |
| base/repeated | rolebook-ordinary | 9.23 (11.4%) | 409.4 (92.9%) | 9.00 (0.0%) | 36.0 (26.7%) |
| rules-4/fresh | cedar-unvalidated | 59.6 (4.8%) | 1621.0 (10.7%) | 59.1 (0.2%) | 200.6 (5.3%) |
| rules-4/fresh | cedar-validated | 82.8 (124.9%) | 1290.6 (11.5%) | 67.4 (1.0%) | 82.1 (13.1%) |
| rules-4/fresh | rolebook-constructor | 32.4 (123.5%) | 892.4 (81.2%) | 29.0 (0.3%) | 51.5 (2.4%) |
| rules-4/fresh | rolebook-ordinary | 25.1 (17.4%) | 1273.8 (162.9%) | 23.0 (0.9%) | 34.5 (11.5%) |
| rules-4/repeated | cedar-unvalidated | 290.5 (112.1%) | 1563.4 (0.0%) | 59.0 (0.8%) | 67.5 (10.4%) |
| rules-4/repeated | cedar-validated | 606.1 (4.3%) | 2897.5 (18.0%) | 67.6 (0.4%) | 89.9 (41.4%) |
| rules-4/repeated | rolebook-constructor | 18.4 (5.7%) | 572.9 (60.6%) | 16.6 (1.2%) | 45.4 (60.1%) |
| rules-4/repeated | rolebook-ordinary | 11.0 (10.3%) | 120.4 (40.9%) | 10.3 (1.0%) | 18.3 (10.1%) |
| rules-16/fresh | cedar-unvalidated | 294.5 (18.3%) | 2353.6 (49.9%) | 103.5 (0.2%) | 2625.3 (59.1%) |
| rules-16/fresh | cedar-validated | 765.7 (76.4%) | 1715.0 (92.0%) | 114.2 (0.8%) | 4451.0 (170.3%) |
| rules-16/fresh | rolebook-constructor | 227.8 (28.8%) | 1024.2 (31.2%) | 35.5 (0.8%) | 113.0 (17.9%) |
| rules-16/fresh | rolebook-ordinary | 32.2 (168.7%) | 640.9 (136.2%) | 29.5 (1.0%) | 102.1 (3.3%) |
| rules-16/repeated | cedar-unvalidated | 822.5 (64.8%) | 3240.4 (22.0%) | 104.1 (0.3%) | 1007.3 (18.0%) |
| rules-16/repeated | cedar-validated | 1110.7 (34.3%) | 3424.0 (16.3%) | 113.4 (0.2%) | 2870.2 (1.8%) |
| rules-16/repeated | rolebook-constructor | 144.4 (1.4%) | 725.6 (154.5%) | 22.6 (0.4%) | 54.8 (2.0%) |
| rules-16/repeated | rolebook-ordinary | 17.0 (4.6%) | 584.3 (0.2%) | 16.5 (0.0%) | 41.3 (18.6%) |

**Rolebook decision and explanation, fresh, 16 rules**

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| check | run average | 29.4 us (90.0%) | 1248.9 us (107.9%) | 21 |
| explain-conditions | run average | 35.5 us (153.0%) | 978.7 us (44.5%) | 21 |

**Cold process, 16 rules**

Taken with earlier code that set the engine up twice, before the first request and the memory reading. Not comparable until rerun.

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| rolebook-ordinary | load | 10.7 ms (12.0%) | 113.0 ms (6.6%) | 21 |
| rolebook-ordinary | compile | 2.07 ms (8.5%) | 5.41 ms (126.3%) | 21 |
| rolebook-ordinary | schema | none |  |  |
| rolebook-ordinary | first request | 1.19 ms (2.5%) | 3.62 ms (13.5%) | 21 |
| rolebook-ordinary | startup total | 14.3 ms (10.7%) | 116.5 ms (15.3%) | 21 |
| rolebook-ordinary | resident memory | 53.1 MiB (0.2%) | 53.5 MiB (0.0%) | 21 |
| cedar-validated | load | 24.0 ms (61.9%) | 129.4 ms (33.3%) | 21 |
| cedar-validated | compile | 62.2 ms (7.9%) | 160.3 ms (26.2%) | 21 |
| cedar-validated | schema | 119.3 ms (2.7%) | 265.9 ms (37.2%) | 21 |
| cedar-validated | first request | 58.6 ms (23.4%) | 167.7 ms (25.2%) | 21 |
| cedar-validated | startup total | 302.0 ms (15.6%) | 500.8 ms (8.7%) | 21 |
| cedar-validated | resident memory | 106.2 MiB (2.8%) | 111.7 MiB (2.9%) | 21 |

## node, session s2

node 24.22.2, Cedar 4.15.0, Apple M1 Max, 32 GiB, Darwin 27.2.0 arm64.
Rolebook `46664d01938442440513ddc528a6609469e6aa16`, `src` tree `b7b3b4f42d5a4d6c8efb2fe9e99ae5e44c037f59`.
21 pairs. Before: 0.0% idle CPU, load 723.52 on 10 CPUs. After: 0.0% idle CPU, load 707.42 on 10 CPUs.
Idle host: **no, session rejected**.

| Lane | Variant | Run p50 (noise) | Run p95 (noise) | Request p50 (noise) | Request p95 (noise) |
| --- | --- | --- | --- | --- | --- |
| base/fresh | cedar-unvalidated | 87.2 (33.2%) | 1827.8 (26.7%) | 47.6 (0.0%) | 206.7 (57.2%) |
| base/fresh | cedar-validated | 70.8 (156.6%) | 1319.0 (61.2%) | 55.2 (0.4%) | 88.8 (84.1%) |
| base/fresh | rolebook-constructor | 32.5 (51.8%) | 708.5 (37.4%) | 27.4 (0.0%) | 177.7 (7.5%) |
| base/fresh | rolebook-ordinary | 23.1 (10.0%) | 658.3 (135.9%) | 21.4 (0.5%) | 27.0 (29.5%) |
| base/repeated | cedar-unvalidated | 59.3 (10.7%) | 559.6 (74.6%) | 46.2 (0.2%) | 71.6 (42.7%) |
| base/repeated | cedar-validated | 193.4 (50.6%) | 926.8 (149.0%) | 53.5 (0.2%) | 157.1 (21.7%) |
| base/repeated | rolebook-constructor | 17.5 (4.9%) | 398.7 (91.3%) | 14.5 (0.7%) | 50.7 (1.5%) |
| base/repeated | rolebook-ordinary | 9.30 (12.1%) | 225.5 (91.1%) | 8.70 (1.2%) | 19.8 (6.3%) |
| rules-4/fresh | cedar-unvalidated | 72.4 (95.2%) | 542.8 (27.8%) | 58.1 (0.2%) | 201.4 (10.7%) |
| rules-4/fresh | cedar-validated | 288.8 (95.2%) | 1319.3 (76.8%) | 67.3 (1.3%) | 300.7 (29.4%) |
| rules-4/fresh | rolebook-constructor | 62.0 (16.2%) | 709.5 (77.6%) | 29.1 (0.7%) | 152.0 (4.0%) |
| rules-4/fresh | rolebook-ordinary | 24.8 (108.2%) | 701.9 (40.4%) | 22.9 (0.4%) | 65.0 (19.1%) |
| rules-4/repeated | cedar-unvalidated | 93.1 (9.9%) | 837.9 (26.7%) | 58.1 (0.9%) | 165.3 (48.6%) |
| rules-4/repeated | cedar-validated | 82.7 (5.7%) | 569.5 (22.9%) | 66.4 (0.3%) | 191.6 (54.3%) |
| rules-4/repeated | rolebook-constructor | 18.3 (3.7%) | 281.2 (80.8%) | 16.2 (0.6%) | 48.8 (31.9%) |
| rules-4/repeated | rolebook-ordinary | 11.4 (13.7%) | 118.8 (81.6%) | 10.3 (1.0%) | 14.8 (9.8%) |
| rules-16/fresh | cedar-unvalidated | 545.6 (32.2%) | 2292.7 (15.7%) | 103.4 (2.0%) | 822.8 (56.7%) |
| rules-16/fresh | cedar-validated | 604.0 (1.1%) | 2788.1 (55.0%) | 114.8 (1.8%) | 2522.0 (90.8%) |
| rules-16/fresh | rolebook-constructor | 138.3 (24.7%) | 1049.3 (95.6%) | 35.7 (1.4%) | 107.0 (1.1%) |
| rules-16/fresh | rolebook-ordinary | 56.8 (19.7%) | 1563.0 (58.0%) | 29.7 (0.0%) | 98.5 (17.7%) |
| rules-16/repeated | cedar-unvalidated | 570.6 (70.3%) | 2122.5 (52.7%) | 102.6 (1.2%) | 1801.6 (78.0%) |
| rules-16/repeated | cedar-validated | 568.2 (64.8%) | 2814.2 (4.2%) | 112.4 (0.5%) | 1597.9 (82.4%) |
| rules-16/repeated | rolebook-constructor | 25.2 (10.2%) | 601.4 (85.8%) | 23.0 (0.9%) | 78.8 (36.5%) |
| rules-16/repeated | rolebook-ordinary | 16.1 (7.6%) | 422.0 (20.0%) | 16.8 (0.0%) | 37.5 (21.6%) |

**Rolebook decision and explanation, fresh, 16 rules**

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| check | run average | 30.3 us (0.1%) | 453.9 us (53.3%) | 21 |
| explain-conditions | run average | 33.6 us (7.7%) | 62.8 us (40.2%) | 21 |

**Cold process, 16 rules**

Taken with earlier code that set the engine up twice, before the first request and the memory reading. Not comparable until rerun.

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| rolebook-ordinary | load | 8.18 ms (1.7%) | 13.6 ms (1.7%) | 21 |
| rolebook-ordinary | compile | 2.45 ms (6.7%) | 9.41 ms (17.8%) | 21 |
| rolebook-ordinary | schema | none |  |  |
| rolebook-ordinary | first request | 1.21 ms (7.7%) | 1.51 ms (89.4%) | 21 |
| rolebook-ordinary | startup total | 13.0 ms (15.0%) | 17.4 ms (19.9%) | 21 |
| rolebook-ordinary | resident memory | 53.3 MiB (0.0%) | 53.6 MiB (0.1%) | 21 |
| cedar-validated | load | 12.6 ms (6.4%) | 27.0 ms (9.9%) | 21 |
| cedar-validated | compile | 23.6 ms (23.0%) | 81.8 ms (45.8%) | 21 |
| cedar-validated | schema | 28.8 ms (31.5%) | 70.1 ms (32.3%) | 21 |
| cedar-validated | first request | 24.9 ms (33.1%) | 103.7 ms (36.4%) | 21 |
| cedar-validated | startup total | 106.5 ms (6.6%) | 217.2 ms (2.7%) | 21 |
| cedar-validated | resident memory | 108.4 MiB (0.1%) | 114.1 MiB (1.6%) | 21 |

## node, session confirm

Unrun.

## bun, session s1

bun 1.4.3, Cedar 4.15.0, Apple M1 Max, 32 GiB, Darwin 27.2.0 arm64.
Rolebook `46664d01938442440513ddc528a6609469e6aa16`, `src` tree `b7b3b4f42d5a4d6c8efb2fe9e99ae5e44c037f59`.
21 pairs. Before: 0.0% idle CPU, load 733.76 on 10 CPUs. After: 0.0% idle CPU, load 719.68 on 10 CPUs.
Idle host: **no, session rejected**.

| Lane | Variant | Run p50 (noise) | Run p95 (noise) | Request p50 (noise) | Request p95 (noise) |
| --- | --- | --- | --- | --- | --- |
| base/fresh | cedar-unvalidated | 126.0 (54.0%) | 1841.3 (60.1%) | 30.2 (0.3%) | 96.1 (14.3%) |
| base/fresh | cedar-validated | 42.9 (6.3%) | 517.2 (18.9%) | 34.5 (0.3%) | 45.6 (90.1%) |
| base/fresh | rolebook-constructor | 10.6 (8.8%) | 584.3 (24.7%) | 9.20 (0.0%) | 16.5 (8.9%) |
| base/fresh | rolebook-ordinary | 7.54 (7.7%) | 369.4 (33.9%) | 7.40 (0.0%) | 16.3 (6.1%) |
| base/repeated | cedar-unvalidated | 31.7 (2.8%) | 510.4 (90.5%) | 29.8 (0.0%) | 34.2 (5.9%) |
| base/repeated | cedar-validated | 41.4 (6.2%) | 1045.1 (36.7%) | 34.0 (0.3%) | 41.3 (13.5%) |
| base/repeated | rolebook-constructor | 6.30 (0.9%) | 886.8 (158.1%) | 5.20 (1.9%) | 13.4 (1.9%) |
| base/repeated | rolebook-ordinary | 3.67 (17.3%) | 29.6 (195.8%) | 3.30 (0.0%) | 7.80 (1.5%) |
| rules-4/fresh | cedar-unvalidated | 38.6 (9.7%) | 513.2 (18.1%) | 37.7 (0.3%) | 48.9 (9.8%) |
| rules-4/fresh | cedar-validated | 45.6 (7.7%) | 582.6 (14.5%) | 42.8 (0.0%) | 57.5 (45.2%) |
| rules-4/fresh | rolebook-constructor | 12.5 (19.2%) | 587.8 (45.7%) | 10.1 (1.0%) | 13.7 (57.5%) |
| rules-4/fresh | rolebook-ordinary | 8.31 (7.0%) | 9.40 (15.5%) | 8.10 (1.2%) | 10.5 (2.3%) |
| rules-4/repeated | cedar-unvalidated | 37.4 (0.2%) | 596.8 (23.0%) | 37.2 (0.8%) | 66.1 (83.4%) |
| rules-4/repeated | cedar-validated | 46.9 (14.1%) | 648.1 (56.2%) | 42.6 (0.2%) | 137.9 (15.7%) |
| rules-4/repeated | rolebook-constructor | 7.27 (12.7%) | 411.6 (156.5%) | 6.00 (0.0%) | 12.7 (5.6%) |
| rules-4/repeated | rolebook-ordinary | 4.42 (13.5%) | 285.4 (150.2%) | 4.00 (0.0%) | 7.70 (6.7%) |
| rules-16/fresh | cedar-unvalidated | 65.5 (12.6%) | 732.2 (18.6%) | 61.2 (0.2%) | 72.5 (3.2%) |
| rules-16/fresh | cedar-validated | 72.5 (15.6%) | 720.9 (46.0%) | 67.1 (0.7%) | 97.8 (16.5%) |
| rules-16/fresh | rolebook-constructor | 14.5 (7.9%) | 309.7 (133.6%) | 12.9 (0.0%) | 23.6 (6.8%) |
| rules-16/fresh | rolebook-ordinary | 11.3 (6.1%) | 19.1 (183.8%) | 10.7 (1.8%) | 14.4 (2.0%) |
| rules-16/repeated | cedar-unvalidated | 238.6 (150.5%) | 1325.8 (11.6%) | 61.1 (0.5%) | 77.0 (18.5%) |
| rules-16/repeated | cedar-validated | 178.9 (28.3%) | 1560.4 (27.9%) | 67.7 (0.9%) | 344.4 (47.2%) |
| rules-16/repeated | rolebook-constructor | 9.64 (15.0%) | 1484.7 (153.3%) | 8.50 (1.2%) | 20.2 (13.6%) |
| rules-16/repeated | rolebook-ordinary | 6.58 (10.0%) | 23.0 (64.8%) | 6.50 (1.6%) | 14.7 (30.4%) |

**Rolebook decision and explanation, fresh, 16 rules**

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| check | run average | 10.1 us (0.9%) | 35.6 us (18.8%) | 21 |
| explain-conditions | run average | 16.6 us (10.5%) | 497.6 us (169.3%) | 21 |

**Cold process, 16 rules**

Taken with earlier code that set the engine up twice, before the first request and the memory reading. Not comparable until rerun.

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| rolebook-ordinary | load | 3.17 ms (23.6%) | 17.9 ms (54.3%) | 21 |
| rolebook-ordinary | compile | 2.23 ms (1.5%) | 3.57 ms (17.6%) | 21 |
| rolebook-ordinary | schema | none |  |  |
| rolebook-ordinary | first request | 1.12 ms (7.9%) | 3.73 ms (127.9%) | 21 |
| rolebook-ordinary | startup total | 7.13 ms (1.0%) | 22.7 ms (11.5%) | 21 |
| rolebook-ordinary | resident memory | 12.5 MiB (2.8%) | 13.6 MiB (1.2%) | 21 |
| cedar-validated | load | 25.7 ms (11.7%) | 54.8 ms (59.1%) | 21 |
| cedar-validated | compile | 78.3 ms (37.2%) | 244.1 ms (30.0%) | 21 |
| cedar-validated | schema | 43.6 ms (72.3%) | 113.4 ms (49.0%) | 21 |
| cedar-validated | first request | 10.6 ms (28.8%) | 43.2 ms (53.4%) | 21 |
| cedar-validated | startup total | 191.4 ms (10.3%) | 351.1 ms (5.9%) | 21 |
| cedar-validated | resident memory | 60.9 MiB (3.9%) | 71.7 MiB (4.3%) | 21 |

## bun, session s2

bun 1.4.3, Cedar 4.15.0, Apple M1 Max, 32 GiB, Darwin 27.2.0 arm64.
Rolebook `46664d01938442440513ddc528a6609469e6aa16`, `src` tree `b7b3b4f42d5a4d6c8efb2fe9e99ae5e44c037f59`.
21 pairs. Before: 0.0% idle CPU, load 706.82 on 10 CPUs. After: 0.0% idle CPU, load 722.51 on 10 CPUs.
Idle host: **no, session rejected**.

| Lane | Variant | Run p50 (noise) | Run p95 (noise) | Request p50 (noise) | Request p95 (noise) |
| --- | --- | --- | --- | --- | --- |
| base/fresh | cedar-unvalidated | 39.8 (2.0%) | 378.8 (134.9%) | 30.3 (0.3%) | 73.7 (38.2%) |
| base/fresh | cedar-validated | 38.7 (6.4%) | 176.9 (10.1%) | 34.3 (0.9%) | 51.3 (5.4%) |
| base/fresh | rolebook-constructor | 11.0 (3.0%) | 133.0 (33.7%) | 9.20 (0.0%) | 17.6 (17.9%) |
| base/fresh | rolebook-ordinary | 7.64 (9.2%) | 192.1 (154.3%) | 7.40 (0.0%) | 12.7 (3.3%) |
| base/repeated | cedar-unvalidated | 35.7 (13.3%) | 855.8 (102.0%) | 29.8 (0.3%) | 41.3 (48.4%) |
| base/repeated | cedar-validated | 37.2 (3.1%) | 438.4 (53.7%) | 33.7 (0.0%) | 40.5 (27.3%) |
| base/repeated | rolebook-constructor | 6.85 (10.8%) | 518.9 (172.6%) | 5.20 (1.9%) | 9.70 (15.0%) |
| base/repeated | rolebook-ordinary | 3.84 (18.9%) | 54.8 (53.2%) | 3.40 (2.9%) | 8.50 (11.5%) |
| rules-4/fresh | cedar-unvalidated | 38.3 (3.4%) | 807.5 (49.1%) | 37.4 (0.3%) | 70.3 (3.4%) |
| rules-4/fresh | cedar-validated | 46.5 (56.3%) | 800.6 (86.1%) | 42.7 (0.2%) | 135.1 (39.6%) |
| rules-4/fresh | rolebook-constructor | 11.4 (16.9%) | 265.0 (127.0%) | 10.3 (1.0%) | 23.2 (49.4%) |
| rules-4/fresh | rolebook-ordinary | 8.43 (20.3%) | 77.4 (159.8%) | 8.20 (2.4%) | 11.0 (97.9%) |
| rules-4/repeated | cedar-unvalidated | 75.7 (23.1%) | 1031.1 (34.7%) | 37.2 (0.3%) | 65.0 (12.8%) |
| rules-4/repeated | cedar-validated | 56.2 (18.5%) | 629.9 (47.7%) | 42.6 (0.2%) | 149.0 (47.6%) |
| rules-4/repeated | rolebook-constructor | 7.39 (17.5%) | 149.9 (25.4%) | 6.00 (1.7%) | 11.7 (9.3%) |
| rules-4/repeated | rolebook-ordinary | 4.50 (16.5%) | 233.0 (5.3%) | 4.20 (2.5%) | 17.0 (16.7%) |
| rules-16/fresh | cedar-unvalidated | 61.5 (4.6%) | 564.8 (99.4%) | 61.0 (0.3%) | 72.8 (72.1%) |
| rules-16/fresh | cedar-validated | 82.5 (2.8%) | 953.2 (37.7%) | 66.4 (1.2%) | 85.0 (15.9%) |
| rules-16/fresh | rolebook-constructor | 16.0 (8.4%) | 312.3 (60.9%) | 13.0 (0.0%) | 42.3 (11.0%) |
| rules-16/fresh | rolebook-ordinary | 11.1 (11.9%) | 191.6 (171.8%) | 10.8 (1.9%) | 14.9 (1.4%) |
| rules-16/repeated | cedar-unvalidated | 64.7 (0.2%) | 198.5 (9.8%) | 61.4 (0.0%) | 80.0 (1.8%) |
| rules-16/repeated | cedar-validated | 71.9 (7.4%) | 873.3 (38.0%) | 66.3 (1.2%) | 85.6 (60.7%) |
| rules-16/repeated | rolebook-constructor | 9.72 (9.9%) | 47.2 (107.9%) | 8.50 (1.2%) | 13.5 (6.2%) |
| rules-16/repeated | rolebook-ordinary | 6.54 (14.7%) | 48.5 (4.4%) | 6.40 (1.6%) | 12.0 (8.3%) |

**Rolebook decision and explanation, fresh, 16 rules**

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| check | run average | 10.5 us (0.2%) | 34.5 us (0.6%) | 21 |
| explain-conditions | run average | 17.8 us (14.3%) | 43.7 us (83.6%) | 21 |

**Cold process, 16 rules**

Taken with earlier code that set the engine up twice, before the first request and the memory reading. Not comparable until rerun.

| Variant | Phase | p50 (noise) | p95 (noise) | Observations |
| --- | --- | --- | --- | --- |
| rolebook-ordinary | load | 5.68 ms (12.1%) | 25.6 ms (10.3%) | 21 |
| rolebook-ordinary | compile | 2.63 ms (15.2%) | 8.63 ms (8.9%) | 21 |
| rolebook-ordinary | schema | none |  |  |
| rolebook-ordinary | first request | 1.13 ms (1.1%) | 1.66 ms (57.0%) | 21 |
| rolebook-ordinary | startup total | 10.2 ms (6.3%) | 33.0 ms (28.8%) | 21 |
| rolebook-ordinary | resident memory | 12.0 MiB (1.7%) | 13.4 MiB (0.1%) | 21 |
| cedar-validated | load | 23.9 ms (3.9%) | 44.0 ms (46.8%) | 21 |
| cedar-validated | compile | 33.8 ms (61.0%) | 145.7 ms (54.2%) | 21 |
| cedar-validated | schema | 23.6 ms (47.4%) | 53.2 ms (28.3%) | 21 |
| cedar-validated | first request | 8.30 ms (13.1%) | 45.7 ms (83.3%) | 21 |
| cedar-validated | startup total | 102.0 ms (4.6%) | 235.3 ms (51.8%) | 21 |
| cedar-validated | resident memory | 60.9 MiB (0.5%) | 67.4 MiB (3.5%) | 21 |

## bun, session confirm

Unrun.

## native, session s1

native rustc 1.99.1 (58cf8f9c3 2026-10-13), Cedar 4.15.0, Apple M1 Max, 32 GiB, Darwin 27.2.0 arm64.
Rolebook `46664d01938442440513ddc528a6609469e6aa16`, `src` tree `b7b3b4f42d5a4d6c8efb2fe9e99ae5e44c037f59`.
21 pairs. Before: 0.0% idle CPU, load 716.91 on 10 CPUs. After: 0.0% idle CPU, load 719.91 on 10 CPUs.
Idle host: **no, session rejected**.

| Lane | Variant | Run p50 (noise) | Run p95 (noise) | Request p50 (noise) | Request p95 (noise) |
| --- | --- | --- | --- | --- | --- |
| base/fresh | native-fresh | 10.1 (1.0%) | 12.8 (23.6%) | 10.5 (0.0%) | 12.1 (14.6%) |
| base/fresh | native-prebuilt | 2.92 (1.4%) | 7.60 (53.6%) | 3.20 (0.0%) | 4.00 (5.4%) |
| rules-16/fresh | native-fresh | 29.1 (86.5%) | 1074.9 (29.4%) | 28.9 (0.3%) | 80.3 (0.6%) |
| rules-16/fresh | native-prebuilt | 21.4 (173.4%) | 299.7 (40.5%) | 21.4 (0.0%) | 26.3 (89.9%) |
| rules-4/fresh | native-fresh | 13.7 (0.7%) | 427.6 (183.1%) | 13.8 (0.7%) | 15.3 (62.9%) |
| rules-4/fresh | native-prebuilt | 6.07 (0.2%) | 10.9 (115.1%) | 6.10 (1.6%) | 15.0 (4.3%) |

## native, session s2

native rustc 1.99.1 (58cf8f9c3 2026-10-13), Cedar 4.15.0, Apple M1 Max, 32 GiB, Darwin 27.2.0 arm64.
Rolebook `46664d01938442440513ddc528a6609469e6aa16`, `src` tree `b7b3b4f42d5a4d6c8efb2fe9e99ae5e44c037f59`.
21 pairs. Before: 0.0% idle CPU, load 722.37 on 10 CPUs. After: 0.0% idle CPU, load 720.5 on 10 CPUs.
Idle host: **no, session rejected**.

| Lane | Variant | Run p50 (noise) | Run p95 (noise) | Request p50 (noise) | Request p95 (noise) |
| --- | --- | --- | --- | --- | --- |
| base/fresh | native-fresh | 9.99 (0.0%) | 317.1 (9.8%) | 10.3 (0.0%) | 11.8 (59.8%) |
| base/fresh | native-prebuilt | 2.92 (0.0%) | 6.46 (78.5%) | 3.10 (3.2%) | 6.80 (78.7%) |
| rules-16/fresh | native-fresh | 29.3 (54.5%) | 245.5 (117.1%) | 29.0 (0.0%) | 80.2 (3.4%) |
| rules-16/fresh | native-prebuilt | 21.9 (1.8%) | 287.9 (130.2%) | 21.7 (0.5%) | 60.4 (89.9%) |
| rules-4/fresh | native-fresh | 13.6 (0.7%) | 81.8 (160.7%) | 13.7 (0.0%) | 14.5 (3.4%) |
| rules-4/fresh | native-prebuilt | 6.09 (1.1%) | 53.8 (178.1%) | 6.20 (0.0%) | 7.00 (1.4%) |

## native, session confirm

Unrun.

## Verdicts

`plan.json` states the rule. A verdict covers only the runtime and host it names.

### Evidence check

Every recorded session holds the complete frozen matrix.
The sessions of one runtime agree on the recorded build and host specification: node (s1, s2); bun (s1, s2); native (s1, s2). Different runtimes are not compared with each other, and two machines with the same specification cannot be told apart.
The six original sessions match `originals.json`. They predate the recorded judging method and
the digest of the whole build, so their build is known only by source tree and one built file.

### Engines

A lead needs all four variant pairs of the engine. This is the only table that can state one.

| Runtime | Host | Engine | Pairs that meet the rule | Verdict |
| --- | --- | --- | --- | --- |
| node 24.22.2 | Apple M1 Max, Darwin 27.2.0 arm64 | rolebook | 0 of 4 | inconclusive |
| node 24.22.2 | Apple M1 Max, Darwin 27.2.0 arm64 | cedar | 0 of 4 | inconclusive |
| bun 1.4.3 | Apple M1 Max, Darwin 27.2.0 arm64 | rolebook | 0 of 4 | inconclusive |
| bun 1.4.3 | Apple M1 Max, Darwin 27.2.0 arm64 | cedar | 0 of 4 | inconclusive |

### Variant pairs

Intermediate evidence. A raw threshold compares the numbers without the noise and host rules, so
in a rejected session it says nothing about the engines.

| Runtime | Claim | s1 | s2 | confirm | Pair result |
| --- | --- | --- | --- | --- | --- |
| node | rolebook-ordinary over cedar-validated | raw threshold not met, session rejected (busy host, 46 of 82 statistics at or above the noise ceiling) | raw threshold met, session rejected (busy host, 44 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| node | rolebook-ordinary over cedar-unvalidated | raw threshold met, session rejected (busy host, 42 of 82 statistics at or above the noise ceiling) | raw threshold met, session rejected (busy host, 46 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| node | rolebook-constructor over cedar-validated | raw threshold not met, session rejected (busy host, 41 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 45 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| node | rolebook-constructor over cedar-unvalidated | raw threshold not met, session rejected (busy host, 40 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 45 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| node | cedar-validated over rolebook-ordinary | raw threshold not met, session rejected (busy host, 46 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 44 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| node | cedar-unvalidated over rolebook-ordinary | raw threshold not met, session rejected (busy host, 42 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 46 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| node | cedar-validated over rolebook-constructor | raw threshold not met, session rejected (busy host, 41 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 45 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| node | cedar-unvalidated over rolebook-constructor | raw threshold not met, session rejected (busy host, 40 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 45 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | rolebook-ordinary over cedar-validated | raw threshold met, session rejected (busy host, 42 of 82 statistics at or above the noise ceiling) | raw threshold met, session rejected (busy host, 42 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | rolebook-ordinary over cedar-unvalidated | raw threshold met, session rejected (busy host, 36 of 82 statistics at or above the noise ceiling) | raw threshold met, session rejected (busy host, 40 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | rolebook-constructor over cedar-validated | raw threshold met, session rejected (busy host, 43 of 82 statistics at or above the noise ceiling) | raw threshold met, session rejected (busy host, 44 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | rolebook-constructor over cedar-unvalidated | raw threshold met, session rejected (busy host, 36 of 82 statistics at or above the noise ceiling) | raw threshold met, session rejected (busy host, 39 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | cedar-validated over rolebook-ordinary | raw threshold not met, session rejected (busy host, 42 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 42 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | cedar-unvalidated over rolebook-ordinary | raw threshold not met, session rejected (busy host, 36 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 40 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | cedar-validated over rolebook-constructor | raw threshold not met, session rejected (busy host, 43 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 44 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
| bun | cedar-unvalidated over rolebook-constructor | raw threshold not met, session rejected (busy host, 36 of 82 statistics at or above the noise ceiling) | raw threshold not met, session rejected (busy host, 39 of 82 statistics at or above the noise ceiling) | unrun | inconclusive |
