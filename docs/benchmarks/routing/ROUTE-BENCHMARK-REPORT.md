# Báo cáo Benchmark: Route Optimization Engine (LogiX)

- **Thời điểm chạy (UTC):** `2026-12-11T07:59:25.553219+00:00`
- **OS / CPU:** `Windows 11` | `12 logical cores`
- **Python / OR-Tools:** `3.13.7` | `ortools 9.15.6755`

## 1. Experiment R1 — Thực nghiệm lõi TP.HCM (60 POIs, 20 trials/size)

| Stops | FIFO (km) | Regional+FIFO (km) | Nearest N. (km) | OR-Tools (km) | Tiết kiệm/FIFO | Tiết kiệm/Reg | Tiết kiệm/NN | Win/NN | Weight/Vol Util | On-Time (FIFO → OR) | P50/P95 (ms) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 5 | 68.39 | 64.41 | 58.35 | **54.66** | 20.57% | 16.05% | 5.92% | 100.0% | 80.5% / 80.6% | 66.0% → **83.0%** | 2001.53 / 2008.77 |
| 10 | 127.36 | 108.91 | 88.82 | **77.83** | 38.34% | 28.67% | 12.37% | 100.0% | 78.4% / 81.0% | 28.5% → **52.5%** | 2001.66 / 2003.08 |
| 15 | 210.62 | 149.44 | 115.9 | **100.5** | 51.75% | 32.63% | 12.84% | 100.0% | 80.2% / 82.1% | 18.7% → **38.3%** | 2001.43 / 2002.01 |
| 20 | 277.15 | 178.58 | 130.99 | **111.92** | 59.25% | 37.21% | 14.36% | 100.0% | 79.1% / 78.6% | 14.5% → **36.5%** | 2000.97 / 2002.9 |
| 30 | 411.63 | 248.15 | 164.59 | **137.97** | 66.24% | 44.21% | 15.76% | 100.0% | 81.7% / 80.5% | 11.7% → **26.7%** | 2001.16 / 2002.51 |
| 50 | 676.33 | 389.42 | 201.75 | **173.27** | 74.28% | 55.4% | 13.93% | 100.0% | 79.2% / 78.2% | 6.8% → **17.9%** | 2001.35 / 2001.74 |

### Kiểm chứng với Nghiệm Tối ưu Chính xác Held-Karp (N = 10, 12, 14)

| Stops | Trials | Mean Gap vs Exact (%) | Max Gap vs Exact (%) | Held-Karp (ms) | OR-Tools (ms) |
|---:|---:|---:|---:|---:|---:|
| 10 | 5 | 0.0% | 0.0% | 5.39 | 2001.06 |
| 12 | 5 | 0.0% | 0.0% | 31.2 | 2001.21 |
| 14 | 5 | 0.0% | 0.0% | 166.79 | 2001.21 |

![R1 TP.HCM Distance Savings](charts/r1_tphcm_distance_savings.png)

## 2. Experiment R2 — Kiểm chuẩn Học thuật TSPLIB (BKS & Optimality Gap)

- **Mean Optimality Gap vs BKS:** FIFO = `318.56%` | Nearest Neighbor = `25.64%` | **OR-Tools GLS (2s) = `1.92%`** | OR-Tools GLS (5s) = `1.68%`

| Instance | Nodes | BKS | FIFO (Gap %) | Nearest N. (Gap %) | OR-Tools 2s (Gap %) | Latency 2s (ms) | OR-Tools 5s (Gap %) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `eil51` | 51 | 426 | 1308 (207.04%) | 511 (19.95%) | **432 (1.41%)** | 2000.6 | 432 (1.41%) |
| `berlin52` | 52 | 7542 | 22205 (194.42%) | 8980 (19.07%) | **7902 (4.77%)** | 2001.3 | 7902 (4.77%) |
| `st70` | 70 | 675 | 3410 (405.19%) | 830 (22.96%) | **683 (1.19%)** | 2001.2 | 683 (1.19%) |
| `eil76` | 76 | 538 | 1969 (265.99%) | 642 (19.33%) | **542 (0.74%)** | 2001.5 | 542 (0.74%) |
| `pr76` | 76 | 108159 | 150781 (39.41%) | 153462 (41.89%) | **110948 (2.58%)** | 2001.4 | 109787 (1.51%) |
| `kroA100` | 100 | 21282 | 191387 (799.29%) | 27807 (30.66%) | **21460 (0.84%)** | 2001.2 | 21379 (0.46%) |

![R2 TSPLIB Optimality Gap](charts/r2_tsplib_optimality_gap.png)

## 3. Experiment R3 — Ablation Metaheuristic & Time-Budget

### 3.1 So sánh Metaheuristic (`time_limit = 2000 ms`)

| Stops | Metaheuristic | Mean Distance (km) | Mean Latency (ms) | P95 Latency (ms) | Default |
|---:|---|---:|---:|---:|---|
| 20 | `PCA_ONLY` | 117.34 | 13.16 | 18.95 |  |
| 20 | `GREEDY_DESCENT` | 117.34 | 13.78 | 17.37 |  |
| 20 | `GUIDED_LOCAL_SEARCH` | 114.9 | 2004.69 | 2017.99 | Prod |
| 20 | `SIMULATED_ANNEALING` | 116.2 | 2001.08 | 2001.36 |  |
| 35 | `PCA_ONLY` | 146.7 | 53.35 | 76.05 |  |
| 35 | `GREEDY_DESCENT` | 146.7 | 53.64 | 79.21 |  |
| 35 | `GUIDED_LOCAL_SEARCH` | 145.73 | 2000.85 | 2001.13 | Prod |
| 35 | `SIMULATED_ANNEALING` | 147.96 | 2000.83 | 2001.23 |  |
| 50 | `PCA_ONLY` | 175.56 | 94.46 | 130.07 |  |
| 50 | `GREEDY_DESCENT` | 175.56 | 102.52 | 134.65 |  |
| 50 | `GUIDED_LOCAL_SEARCH` | 172.43 | 2001.01 | 2001.34 | Prod |
| 50 | `SIMULATED_ANNEALING` | 177.89 | 2000.98 | 2001.26 |  |

### 3.2 Quality–Latency Trade-off của `GUIDED_LOCAL_SEARCH`

| Stops | Time Budget (ms) | Mean Distance (km) | Actual Latency (ms) |
|---:|---:|---:|---:|
| 35 | 200 | 146.7 | 200.9 |
| 35 | 500 | 146.67 | 500.7 |
| 35 | 1000 | 145.73 | 1000.7 |
| 35 | 2000 | 145.73 | 2000.9 |
| 35 | 5000 | 145.43 | 5000.9 |
| 50 | 200 | 174.35 | 201.0 |
| 50 | 500 | 174.28 | 500.9 |
| 50 | 1000 | 173.93 | 1000.9 |
| 50 | 2000 | 172.43 | 2001.0 |
| 50 | 5000 | 171.5 | 5001.0 |

![R3 Metaheuristic Tradeoff](charts/r3_metaheuristic_tradeoff.png)

## 4. Experiment R4 — Constraints, Edge Cases & Resilience

- **Kết quả:** `12/12 PASSED`

| Case ID | Nhóm | Mô tả | Chi tiết | Latency (ms) | Result |
|---|---|---|---|---:|---|
| `EDGE_ZERO_STOPS` | `SOLVER_BOUNDARY` | 0 điểm dừng -> trả về FEASIBLE, quãng đường 0.0m | `status=FEASIBLE, dist=0.0` | 0.03 | **PASS** |
| `EDGE_SINGLE_STOP` | `SOLVER_BOUNDARY` | 1 điểm dừng -> trả về OPTIMAL, tổng quãng đường khứ hồi chính xác | `status=OPTIMAL, dist=15628.0m` | 0.04 | **PASS** |
| `EDGE_EXACT_CAPACITY_100PCT` | `CAPACITY_CONSTRAINT` | Tổng trọng lượng & thể tích chạm đúng 100.0% sức chứa xe | `status=OPTIMAL` | 2001.71 | **PASS** |
| `EDGE_OVER_WEIGHT_ONLY` | `CAPACITY_CONSTRAINT` | Vượt trọng lượng (1050kg > 1000kg) dù thể tích đạt (4.0m3 <= 8.0m3) -> INFEASIBLE | `status=INFEASIBLE` | 0.06 | **PASS** |
| `EDGE_OVER_VOLUME_ONLY` | `CAPACITY_CONSTRAINT` | Hàng nhẹ nhưng cồng kềnh vượt thể tích (8.5m3 > 8.0m3) dù trọng lượng đạt -> INFEASIBLE | `status=INFEASIBLE` | 0.04 | **PASS** |
| `EDGE_COLOCATED_50M` | `ENGINE_CONSOLIDATION` | 2 điểm cách nhau <= 50m trong tuyến 8 điểm phải được gộp đi liền kề nhau | `positions=(5, 4) adjacent=True` | 2491.48 | **PASS** |
| `EDGE_VIETNAM_CORRIDOR_NS` | `VIETNAM_CORRIDOR` | Tuyến liên miền TP.HCM -> Đà Nẵng -> Hà Nội đi qua hành lang QL1A, không cắt qua Lào/Campuchia | `corridor_active=True, pts=15, dist_km=1728.5` | 37.9 | **PASS** |
| `EDGE_OSRM_FALLBACK` | `RESILIENCE` | Khi OSRM lỗi/unreachable, ResilientDistanceService tự fallback sang Haversine | `provider=Haversine Distance (Fail-safe Fallback), is_fallback=True` | 20.39 | **PASS** |
| `EDGE_CHECKER_MISSING_STOP` | `SOLUTION_CHECKER` | SolutionChecker phát hiện thiếu điểm dừng trong hoán vị (Negative test) | `Số lượng điểm dừng không khớp: mong đợi 4, thực tế 3.; Thiếu các điểm dừng: [4].` | 0.02 | **PASS** |
| `EDGE_CHECKER_DUPLICATE_STOP` | `SOLUTION_CHECKER` | SolutionChecker phát hiện lặp điểm dừng trong hoán vị (Negative test) | `Thiếu các điểm dừng: [4].` | 0.01 | **PASS** |
| `EDGE_CHECKER_OVER_WEIGHT` | `SOLUTION_CHECKER` | SolutionChecker phát hiện tổng tải trọng vượt giới hạn xe (Negative test) | `Quá tải trọng: tổng 1100.0kg > sức chứa 1000.0kg.` | 0.01 | **PASS** |
| `EDGE_CHECKER_OVER_VOLUME` | `SOLUTION_CHECKER` | SolutionChecker phát hiện tổng thể tích vượt giới hạn xe (Negative test) | `Quá thể tích: tổng 9.00m3 > sức chứa 8.00m3.` | 0.01 | **PASS** |

## 5. Experiment R5 — Scalability & Concurrency

### 5.1 Scaling theo số điểm dừng (`N = 5..100`)

| Stops (N) | Matrix (ms) | Solver P50 (ms) | Solver P95 (ms) | Solver Max (ms) | <= 5s SLA |
|---:|---:|---:|---:|---:|---|
| 5 | 0.12 | 2001.05 | 2002.07 | 2002.67 | **PASS** |
| 10 | 0.43 | 2001.18 | 2001.66 | 2001.75 | **PASS** |
| 20 | 1.18 | 2001.23 | 2003.03 | 2004.22 | **PASS** |
| 30 | 2.64 | 2000.83 | 2003.68 | 2005.76 | **PASS** |
| 50 | 7.24 | 2001.06 | 2001.54 | 2001.72 | **PASS** |
| 75 | 17.56 | 2001.43 | 2001.92 | 2002.01 | **PASS** |
| 100 | 28.5 | 2001.11 | 2002.38 | 2003.11 | **PASS** |

### 5.2 Concurrency Batch 50 Routes (`N = 20` stops)

| Workers | Routes | Wall Time (s) | Throughput (routes/s) | Speedup | Route P50 (ms) | Route P95 (ms) |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 50 | 100.106 | 0.5 | 1.0x | 2001.95 | 2002.89 |
| 2 | 50 | 51.558 | 0.97 | 1.94x | 2002.55 | 2003.55 |
| 4 | 50 | 28.821 | 1.73 | 3.47x | 2003.31 | 2025.11 |
| 8 | 50 | 18.619 | 2.69 | 5.38x | 2006.6 | 2025.81 |

![R5 Scalability & Concurrency](charts/r5_scalability_concurrency.png)

