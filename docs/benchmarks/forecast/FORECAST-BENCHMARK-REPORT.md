# Bao cao Benchmark: Demand Forecasting Engine (LogiX)

- **Thoi diem chay (UTC):** `2026-12-10T08:52:36.149300+00:00`
- **OS / CPU:** `Windows 11` | `12 logical cores`
- **Python / Prophet:** `3.13.7` | `prophet 1.5.0`

## 1. Tong quan ket qua

## 2. Experiment F1 — Store Item Demand (50 series x 4 rolling cutoffs)

### Horizon 7 ngay

- **Win Rate (Prophet Prod vs Seasonal Naive 7):** `83.5%`
- **Win Rate (Prophet Prod vs Moving Average 7):** `76.5%`

| Phuong phap | Mean RMSE | Mean MAE | Mean MAPE (%) | P80 Coverage | Mean Latency (ms) |
|---|---:|---:|---:|---:|---:|
| Meta Prophet (Prod) | 9.6508 | 8.3407 | 21.22 | 0.6343 | 147.68 |
| Meta Prophet (+Yearly) | 10.1985 | 8.8205 | 21.6 | 0.605 | 160.32 |
| Seasonal Naive 7 | 12.193 | 10.1821 | 25.65 | None | 0.0 |
| Moving Average 7 | 11.7541 | 10.0028 | 25.13 | None | 0.0 |
| Naive | 12.8764 | 10.9814 | 24.83 | None | 0.0 |

### Horizon 14 ngay

- **Win Rate (Prophet Prod vs Seasonal Naive 7):** `90.0%`
- **Win Rate (Prophet Prod vs Moving Average 7):** `82.5%`

| Phuong phap | Mean RMSE | Mean MAE | Mean MAPE (%) | P80 Coverage | Mean Latency (ms) |
|---|---:|---:|---:|---:|---:|
| Meta Prophet (Prod) | 9.7793 | 8.3012 | 20.78 | 0.6339 | 147.68 |
| Meta Prophet (+Yearly) | 11.806 | 10.1637 | 23.7 | 0.5643 | 160.32 |
| Seasonal Naive 7 | 12.4352 | 10.2757 | 25.47 | None | 0.0 |
| Moving Average 7 | 11.8534 | 10.0045 | 24.96 | None | 0.0 |
| Naive | 12.9761 | 10.9679 | 24.56 | None | 0.0 |

![F1 Model Comparison](charts/f1_model_comparison.png)

## 3. Experiment F2 — M5 Regimes & 10 Deterministic Edge Cases

### 3.1 Edge Cases (`edge_cases.json`): `10/10 PASSED`

| Series ID | Mo ta | Expected Fallback | Actual Fallback | Reason | Result |
|---|---|---:|---:|---|---|
| `EDGE_SHORT_5D` | Chuỗi cực ngắn 5 ngày (< 14) | True | True | `INSUFFICIENT_HISTORY_LT_14_DAYS (observed=5)` | **PASS** |
| `EDGE_SHORT_10D` | Chuỗi ngắn 10 ngày (< 14) | True | True | `INSUFFICIENT_HISTORY_LT_14_DAYS (observed=10)` | **PASS** |
| `EDGE_SHORT_13D` | Chuỗi sát ngưỡng 13 ngày (< 14) | True | True | `INSUFFICIENT_HISTORY_LT_14_DAYS (observed=13)` | **PASS** |
| `EDGE_ZERO_88PCT` | 34 ngày với ~88.2% số 0 (> 85%) | True | True | `EXTREME_ZERO_SPARSITY (zero_ratio=0.88, nonzero=4)` | **PASS** |
| `EDGE_ZERO_95PCT` | 40 ngày chỉ 2 ngày dương (95% số 0) | True | True | `EXTREME_ZERO_SPARSITY (zero_ratio=0.95, nonzero=2)` | **PASS** |
| `EDGE_ALL_ZEROS_30D` | 30 ngày toàn 0 (không phát sinh đơn) | True | True | `EXTREME_ZERO_SPARSITY (zero_ratio=1.00, nonzero=0)` | **PASS** |
| `EDGE_CALENDAR_GAPS_28D` | 10 bản ghi rải rác trên 28 ngày lịch (kiểm tra fill_missing_dates) | False | False | `None` | **PASS** |
| `EDGE_NEGATIVE_CLAMP_30D` | 30 ngày có giá trị âm thô (kiểm tra clamp >= 0) | False | False | `None` | **PASS** |
| `EDGE_SPIKE_10X_45D` | 45 ngày có đột biến đỉnh 10x tại giữa chuỗi | False | False | `None` | **PASS** |
| `EDGE_CONSTANT_30D` | 30 ngày nhu cầu hằng số (= 20.0) | False | False | `None` | **PASS** |

### 3.2 M5 Forecasting Accuracy (CA_1, 20 series)

| Nhom du lieu | So series | Fallback Rate (%) | Pipeline RMSE | Pipeline MAE | MA-7 RMSE | Seasonal Naive 7 RMSE |
|---|---:|---:|---:|---:|---:|---:|
| `DENSE_FOODS_3` | 10 | 0.0% | 8.914 | 7.2356 | 10.4487 | 10.1526 |
| `SPARSE_EXTREME` | 5 | 90.0% | 0.4998 | 0.3665 | 0.4868 | 0.6413 |
| `SPARSE_MODERATE` | 5 | 0.0% | 5.9503 | 4.4434 | 5.3602 | 7.1931 |

![F2 M5 Regimes](charts/f2_m5_regime_comparison.png)

## 4. Experiment F3 — Hyperparameter Sensitivity Grid (3x3)

- **Production Default (`cps=0.05, fourier=3`):** MAE=`7.1169`, RMSE=`8.5739`, Latency=`154.05ms`
- **Best by MAE (`cps=0.25, fourier=5`):** MAE=`6.6422`, RMSE=`8.0761`, Latency=`159.47ms`

| `changepoint_prior_scale` | `fourier_order` | Mean MAE | Mean RMSE | P80 Coverage | Mean Latency (ms) | Default |
|---:|---:|---:|---:|---:|---:|---|
| 0.01 | 3 | 8.7855 | 10.2386 | 0.6452 | 150.55 |  |
| 0.01 | 5 | 8.9726 | 10.393 | 0.631 | 156.32 |  |
| 0.01 | 7 | 8.9102 | 10.3516 | 0.631 | 167.56 |  |
| 0.05 | 3 | 7.1169 | 8.5739 | 0.7429 | 154.05 | Prod |
| 0.05 | 5 | 7.125 | 8.586 | 0.7452 | 154.93 |  |
| 0.05 | 7 | 7.1276 | 8.5867 | 0.7357 | 154.46 |  |
| 0.25 | 3 | 6.6485 | 8.0822 | 0.75 | 156.79 |  |
| 0.25 | 5 | 6.6422 | 8.0761 | 0.7571 | 159.47 |  |
| 0.25 | 7 | 6.6431 | 8.0773 | 0.7548 | 165.12 |  |

![F3 Hyperparameter Heatmap](charts/f3_hyperparam_heatmap.png)

## 5. Experiment F4 — Batch Concurrency & SLA (`NFR-AI-003` <= 60s)

| Workers | Series | Wall Time (s) | Throughput (series/s) | Speedup | P50 (ms) | P95 (ms) | Dat NFR-AI-003 (<=60s) |
|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | 100 | 26.714 | 3.74 | 1.0x | 263.8 | 288.13 | **PASS** |
| 2 | 100 | 15.201 | 6.58 | 1.76x | 264.96 | 318.03 | **PASS** |
| 4 | 100 | 10.744 | 9.31 | 2.49x | 344.04 | 528.37 | **PASS** |
| 8 | 100 | 8.184 | 12.22 | 3.26x | 476.53 | 608.68 | **PASS** |

![F4 Batch Scaling](charts/f4_batch_scaling.png)

