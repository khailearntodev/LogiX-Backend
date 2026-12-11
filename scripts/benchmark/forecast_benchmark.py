"""
LogiX Demand Forecasting Benchmark Suite (Experiments F1-F4).

Directly benchmarks the production Meta Prophet & fallback pipeline in:
  apps/forecast-service/src/logix_forecast/engine/

Experiments:
  F1: Store Item Demand (50 series x 4 rolling cutoffs, 7d & 14d horizons)
      Compares Meta Prophet (Prod), Meta Prophet (+Yearly), Seasonal Naive 7,
      Moving Average 7, and Naive + P80 Coverage & Win Rate.
  F2: M5 CA_1 Regimes (20 series across Dense / Sparse Moderate / Sparse Extreme)
      + 10 deterministic edge cases (edge_cases.json).
  F3: Hyperparameter Sensitivity 3x3 Grid on 15 Store Item series
      (changepoint_prior_scale in [0.01, 0.05, 0.25] x fourier_order in [3, 5, 7]).
  F4: Batch Latency & Concurrency Scaling (100 series with 1, 2, 4, 8 workers)
      verifying NFR-AI-003 (<= 60s SLA).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import logging
import os
import platform
import statistics
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

BENCHMARK_DIR = Path(__file__).resolve().parent
BACKEND_ROOT = BENCHMARK_DIR.parents[1]
FORECAST_SRC = BACKEND_ROOT / "apps" / "forecast-service" / "src"
if str(FORECAST_SRC) not in sys.path:
    sys.path.insert(0, str(FORECAST_SRC))

from logix_forecast.engine.baselines import (  # noqa: E402
    moving_average_7_forecast,
    naive_forecast,
    seasonal_naive_7_forecast,
)
from logix_forecast.engine.metrics import evaluate_method_metrics  # noqa: E402
from logix_forecast.engine.pipeline import run_series_forecast_pipeline  # noqa: E402
from logix_forecast.engine.preprocessor import fill_missing_dates  # noqa: E402
from logix_forecast.engine.prophet_model import ProphetForecaster  # noqa: E402
from logix_forecast.engine.schemas import DemandObservationIn  # noqa: E402

PROCESSED_DIR = BENCHMARK_DIR / "data" / "processed"
DOCS_DIR = BACKEND_ROOT / "docs" / "benchmarks" / "forecast"
CHARTS_DIR = DOCS_DIR / "charts"


def _suppress_noisy_loggers() -> None:
    for name in ("cmdstanpy", "prophet", "prophet.plot"):
        log = logging.getLogger(name)
        log.setLevel(logging.ERROR)
        log.propagate = False


def _run_f4_worker(
    task: tuple[str, list[tuple[date, float]], int],
) -> tuple[str, float, bool]:
    """Top-level spawn-safe worker for F4 batch throughput measurement."""
    _suppress_noisy_loggers()
    series_id, pairs, horizon = task
    obs = [
        DemandObservationIn(demand_date=d, fulfilled_quantity=q) for d, q in pairs
    ]
    t0 = time.perf_counter()
    res = run_series_forecast_pipeline(obs, horizon=horizon)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return series_id, elapsed_ms, res.used_fallback


def _load_csv_series(
    csv_path: Path, group_col: str | None = None
) -> dict[str, dict[str, Any]]:
    """Load processed CSV into {series_id: {'group': ..., 'observations': [...]}}."""
    df = pd.read_csv(csv_path)
    df["date"] = pd.to_datetime(df["date"]).dt.date
    result: dict[str, dict[str, Any]] = {}
    for sid, grp in df.groupby("series_id", sort=True):
        grp_sorted = grp.sort_values("date")
        obs = [
            DemandObservationIn(demand_date=d, fulfilled_quantity=float(s))
            for d, s in zip(grp_sorted["date"], grp_sorted["sales"])
        ]
        meta_group = (
            str(grp_sorted[group_col].iloc[0])
            if group_col and group_col in grp_sorted.columns
            else "DEFAULT"
        )
        result[str(sid)] = {"group": meta_group, "observations": obs}
    return result


def _actual_window(
    observations: list[DemandObservationIn], cutoff_date: date, horizon: int
) -> list[float]:
    daily: dict[date, float] = {}
    for o in observations:
        daily[o.demand_date] = daily.get(o.demand_date, 0.0) + float(
            o.fulfilled_quantity
        )
    return [
        daily.get(cutoff_date + timedelta(days=offset), 0.0)
        for offset in range(1, horizon + 1)
    ]


def _percentile(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    return float(np.percentile(np.array(values, dtype=float), q))


def _summarize_metrics(rows: list[dict[str, Any]]) -> dict[str, Any]:
    if not rows:
        return {"count": 0}
    rmses = [r["rmse"] for r in rows]
    maes = [r["mae"] for r in rows]
    mapes = [r["mape"] for r in rows if r["mape"] is not None]
    covs = [r["p80_coverage"] for r in rows if r.get("p80_coverage") is not None]
    lats = [r["latency_ms"] for r in rows if r.get("latency_ms") is not None]
    return {
        "count": len(rows),
        "rmse_mean": round(float(np.mean(rmses)), 4),
        "rmse_median": round(float(np.median(rmses)), 4),
        "mae_mean": round(float(np.mean(maes)), 4),
        "mae_median": round(float(np.median(maes)), 4),
        "mape_mean": round(float(np.mean(mapes)), 2) if mapes else None,
        "mape_median": round(float(np.median(mapes)), 2) if mapes else None,
        "p80_coverage": round(float(np.mean(covs)), 4) if covs else None,
        "latency_ms_mean": round(float(np.mean(lats)), 2) if lats else None,
        "latency_ms_p95": round(_percentile(lats, 95), 2) if lats else None,
    }


def run_f1() -> dict[str, Any]:
    csv_path = PROCESSED_DIR / "store_item_50.csv"
    if not csv_path.exists():
        print("[F1] Bo qua vi thieu data/processed/store_item_50.csv")
        return {"status": "SKIPPED_MISSING_RAW_CSV", "file": str(csv_path)}

    print("\n=== Experiment F1: Store Item Demand (50 series x 4 cutoffs, 7d & 14d) ===")
    series_map = _load_csv_series(csv_path)
    horizons = [7, 14]
    cutoff_offsets = [120, 90, 60, 30]
    method_order = [
        ("Meta Prophet (Prod)", "MODEL"),
        ("Meta Prophet (+Yearly)", "MODEL"),
        ("Seasonal Naive 7", "BASELINE"),
        ("Moving Average 7", "BASELINE"),
        ("Naive", "BASELINE"),
    ]

    records: dict[int, dict[str, list[dict[str, Any]]]] = {
        h: {m: [] for m, _ in method_order} for h in horizons
    }
    win_vs_snaive: dict[int, list[bool]] = {h: [] for h in horizons}
    win_vs_ma7: dict[int, list[bool]] = {h: [] for h in horizons}

    total_series = len(series_map)
    for idx, (sid, entry) in enumerate(sorted(series_map.items()), start=1):
        obs: list[DemandObservationIn] = entry["observations"]
        max_date = max(o.demand_date for o in obs)
        cutoffs = [max_date - timedelta(days=off) for off in cutoff_offsets]

        for cutoff in cutoffs:
            train_obs = [o for o in obs if o.demand_date <= cutoff]
            pre = fill_missing_dates(train_obs)

            max_h = max(horizons)
            t0 = time.perf_counter()
            p_prod = ProphetForecaster(
                interval_width=0.80,
                weekly_seasonality=True,
                yearly_seasonality=False,
                fourier_order=3,
                changepoint_prior_scale=0.05,
            ).fit_predict(pre.dates, pre.values, horizon=max_h)
            lat_prod = (time.perf_counter() - t0) * 1000.0

            t1 = time.perf_counter()
            p_yearly = ProphetForecaster(
                interval_width=0.80,
                weekly_seasonality=True,
                yearly_seasonality=True,
                fourier_order=3,
                changepoint_prior_scale=0.05,
            ).fit_predict(pre.dates, pre.values, horizon=max_h)
            lat_yearly = (time.perf_counter() - t1) * 1000.0

            snaive_all = seasonal_naive_7_forecast(pre.values, horizon=max_h)
            ma7_all = moving_average_7_forecast(pre.values, horizon=max_h)
            naive_all = naive_forecast(pre.values, horizon=max_h)

            for h in horizons:
                y_true = _actual_window(obs, cutoff, h)
                eval_start = cutoff + timedelta(days=1)
                eval_end = cutoff + timedelta(days=h)

                preds_by_method: dict[str, tuple[list[float], float | None, float | None]] = {
                    "Meta Prophet (Prod)": (
                        [pt.predicted for pt in p_prod.future_points[:h]],
                        sum(
                            1
                            for pt, yt in zip(p_prod.future_points[:h], y_true)
                            if pt.lower_bound <= yt <= pt.upper_bound
                        )
                        / h,
                        lat_prod,
                    ),
                    "Meta Prophet (+Yearly)": (
                        [pt.predicted for pt in p_yearly.future_points[:h]],
                        sum(
                            1
                            for pt, yt in zip(p_yearly.future_points[:h], y_true)
                            if pt.lower_bound <= yt <= pt.upper_bound
                        )
                        / h,
                        lat_yearly,
                    ),
                    "Seasonal Naive 7": (snaive_all[:h], None, 0.0),
                    "Moving Average 7": (ma7_all[:h], None, 0.0),
                    "Naive": (naive_all[:h], None, 0.0),
                }

                rmse_lookup: dict[str, float] = {}
                for m_name, m_type in method_order:
                    y_pred, cov, lat = preds_by_method[m_name]
                    m_out = evaluate_method_metrics(
                        y_true=y_true,
                        y_pred=y_pred,
                        method_name=m_name,
                        method_type=m_type,  # type: ignore[arg-type]
                        evaluation_start_date=eval_start,
                        evaluation_end_date=eval_end,
                    )
                    rmse_lookup[m_name] = m_out.rmse
                    records[h][m_name].append(
                        {
                            "series_id": sid,
                            "cutoff": cutoff.isoformat(),
                            "rmse": m_out.rmse,
                            "mae": m_out.mae,
                            "mape": m_out.mape,
                            "p80_coverage": cov,
                            "latency_ms": lat,
                        }
                    )

                win_vs_snaive[h].append(
                    rmse_lookup["Meta Prophet (Prod)"]
                    < rmse_lookup["Seasonal Naive 7"]
                )
                win_vs_ma7[h].append(
                    rmse_lookup["Meta Prophet (Prod)"]
                    < rmse_lookup["Moving Average 7"]
                )

        if idx % 10 == 0 or idx == total_series:
            print(f"  [F1] Da chay {idx}/{total_series} series...")

    summary: dict[str, Any] = {
        "status": "COMPLETED",
        "series_count": total_series,
        "cutoffs_per_series": len(cutoff_offsets),
        "horizons": {},
    }
    for h in horizons:
        methods_summary = {
            m_name: _summarize_metrics(records[h][m_name])
            for m_name, _ in method_order
        }
        summary["horizons"][str(h)] = {
            "methods": methods_summary,
            "win_rate_prod_vs_snaive_pct": round(
                100.0 * sum(win_vs_snaive[h]) / max(1, len(win_vs_snaive[h])), 2
            ),
            "win_rate_prod_vs_ma7_pct": round(
                100.0 * sum(win_vs_ma7[h]) / max(1, len(win_vs_ma7[h])), 2
            ),
        }
    return summary


def _run_edge_cases() -> dict[str, Any]:
    edge_path = PROCESSED_DIR / "edge_cases.json"
    if not edge_path.exists():
        return {"status": "MISSING_EDGE_CASES_JSON", "cases": []}

    cases = json.loads(edge_path.read_text(encoding="utf-8"))
    results: list[dict[str, Any]] = []
    passed = 0

    for case in cases:
        obs = [
            DemandObservationIn.model_construct(
                demand_date=date.fromisoformat(o["demand_date"]),
                fulfilled_quantity=float(o["fulfilled_quantity"]),
            )
            for o in case["observations"]
        ]
        t0 = time.perf_counter()
        res = run_series_forecast_pipeline(obs, horizon=7)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        exp_fallback = bool(case["expected_fallback"])
        exp_prefix = case.get("expected_reason_prefix")

        fallback_match = res.used_fallback == exp_fallback
        if exp_fallback and exp_prefix:
            reason_match = bool(
                res.fallback_reason and res.fallback_reason.startswith(exp_prefix)
            )
        else:
            reason_match = True

        points_valid = len(res.forecast_points) == 7 and all(
            np.isfinite(pt.predicted_quantity)
            and pt.predicted_quantity >= 0.0
            and np.isfinite(pt.lower_bound)
            and pt.lower_bound >= 0.0
            and np.isfinite(pt.upper_bound)
            and pt.upper_bound >= pt.predicted_quantity
            for pt in res.forecast_points
        )

        ok = fallback_match and reason_match and points_valid
        if ok:
            passed += 1

        results.append(
            {
                "series_id": case["series_id"],
                "description": case["description"],
                "expected_fallback": exp_fallback,
                "actual_used_fallback": res.used_fallback,
                "expected_reason_prefix": exp_prefix,
                "actual_reason": res.fallback_reason,
                "status": res.status,
                "model_name": res.model_name,
                "points_valid": points_valid,
                "latency_ms": latency_ms,
                "passed": ok,
            }
        )

    return {
        "status": "COMPLETED",
        "total": len(cases),
        "passed": passed,
        "failed": len(cases) - passed,
        "cases": results,
    }


def run_f2() -> dict[str, Any]:
    print("\n=== Experiment F2: M5 CA_1 Regimes & 10 Deterministic Edge Cases ===")
    edge_summary = _run_edge_cases()
    print(
        f"  [F2][Edge Cases] {edge_summary.get('passed', 0)}/{edge_summary.get('total', 0)} PASSED"
    )

    m5_path = PROCESSED_DIR / "m5_ca1_20.csv"
    if not m5_path.exists():
        print("  [F2][M5] Bo qua M5 CA_1 vi thieu data/processed/m5_ca1_20.csv")
        return {
            "status": "PARTIAL_EDGE_CASES_ONLY",
            "edge_cases": edge_summary,
            "m5_regimes": {"status": "SKIPPED_MISSING_RAW_CSV"},
        }

    series_map = _load_csv_series(m5_path, group_col="group")
    horizon = 14
    cutoff_offsets = [35, 14]
    by_group: dict[str, dict[str, Any]] = {}

    for sid, entry in sorted(series_map.items()):
        grp_name = entry["group"]
        obs: list[DemandObservationIn] = entry["observations"]
        bucket = by_group.setdefault(
            grp_name,
            {
                "series_ids": set(),
                "eval_count": 0,
                "fallback_count": 0,
                "pipeline_rows": [],
                "ma7_rows": [],
                "snaive_rows": [],
            },
        )
        bucket["series_ids"].add(sid)
        max_date = max(o.demand_date for o in obs)

        for off in cutoff_offsets:
            cutoff = max_date - timedelta(days=off)
            train_obs = [o for o in obs if o.demand_date <= cutoff]
            y_true = _actual_window(obs, cutoff, horizon)
            eval_start = cutoff + timedelta(days=1)
            eval_end = cutoff + timedelta(days=horizon)

            t0 = time.perf_counter()
            res = run_series_forecast_pipeline(train_obs, horizon=horizon)
            lat_ms = (time.perf_counter() - t0) * 1000.0

            bucket["eval_count"] += 1
            if res.used_fallback:
                bucket["fallback_count"] += 1

            y_pipe = [pt.predicted_quantity for pt in res.forecast_points]
            y_ma7 = [pt.baseline_moving_average_7 for pt in res.forecast_points]
            y_sn7 = [pt.baseline_seasonal_naive_7 for pt in res.forecast_points]
            cov = (
                sum(
                    1
                    for pt, yt in zip(res.forecast_points, y_true)
                    if pt.lower_bound <= yt <= pt.upper_bound
                )
                / horizon
            )

            m_pipe = evaluate_method_metrics(
                y_true=y_true,
                y_pred=y_pipe,
                method_name=res.model_name,
                method_type="MODEL",
                evaluation_start_date=eval_start,
                evaluation_end_date=eval_end,
            )
            m_ma7 = evaluate_method_metrics(
                y_true=y_true,
                y_pred=y_ma7,
                method_name="Moving Average 7",
                method_type="BASELINE",
                evaluation_start_date=eval_start,
                evaluation_end_date=eval_end,
            )
            m_sn7 = evaluate_method_metrics(
                y_true=y_true,
                y_pred=y_sn7,
                method_name="Seasonal Naive 7",
                method_type="BASELINE",
                evaluation_start_date=eval_start,
                evaluation_end_date=eval_end,
            )
            bucket["pipeline_rows"].append(
                {
                    "rmse": m_pipe.rmse,
                    "mae": m_pipe.mae,
                    "mape": m_pipe.mape,
                    "p80_coverage": cov,
                    "latency_ms": lat_ms,
                }
            )
            bucket["ma7_rows"].append(
                {"rmse": m_ma7.rmse, "mae": m_ma7.mae, "mape": m_ma7.mape}
            )
            bucket["snaive_rows"].append(
                {"rmse": m_sn7.rmse, "mae": m_sn7.mae, "mape": m_sn7.mape}
            )

    regime_summary: dict[str, Any] = {}
    for grp_name, bucket in sorted(by_group.items()):
        ev_cnt = max(1, bucket["eval_count"])
        regime_summary[grp_name] = {
            "series_count": len(bucket["series_ids"]),
            "eval_count": bucket["eval_count"],
            "fallback_rate_pct": round(100.0 * bucket["fallback_count"] / ev_cnt, 2),
            "pipeline": _summarize_metrics(bucket["pipeline_rows"]),
            "ma7": _summarize_metrics(bucket["ma7_rows"]),
            "seasonal_naive_7": _summarize_metrics(bucket["snaive_rows"]),
        }
        print(
            f"  [F2][{grp_name}] fallback={regime_summary[grp_name]['fallback_rate_pct']}%, "
            f"Pipeline RMSE={regime_summary[grp_name]['pipeline'].get('rmse_mean')}, "
            f"MA7 RMSE={regime_summary[grp_name]['ma7'].get('rmse_mean')}"
        )

    return {
        "status": "COMPLETED",
        "edge_cases": edge_summary,
        "m5_regimes": {"status": "COMPLETED", "horizon": horizon, "groups": regime_summary},
    }


def run_f3() -> dict[str, Any]:
    csv_path = PROCESSED_DIR / "store_item_50.csv"
    if not csv_path.exists():
        print("[F3] Bo qua vi thieu data/processed/store_item_50.csv")
        return {"status": "SKIPPED_MISSING_RAW_CSV", "file": str(csv_path)}

    print("\n=== Experiment F3: Hyperparameter Grid 3x3 (15 Store Item series) ===")
    series_map = _load_csv_series(csv_path)
    selected_ids = sorted(series_map.keys())[:15]
    cps_grid = [0.01, 0.05, 0.25]
    fourier_grid = [3, 5, 7]
    horizon = 14
    cutoff_offsets = [45, 15]

    grid_results: list[dict[str, Any]] = []
    for cps in cps_grid:
        for fo in fourier_grid:
            rows: list[dict[str, Any]] = []
            for sid in selected_ids:
                obs: list[DemandObservationIn] = series_map[sid]["observations"]
                max_date = max(o.demand_date for o in obs)
                for off in cutoff_offsets:
                    cutoff = max_date - timedelta(days=off)
                    train_obs = [o for o in obs if o.demand_date <= cutoff]
                    pre = fill_missing_dates(train_obs)
                    y_true = _actual_window(obs, cutoff, horizon)

                    t0 = time.perf_counter()
                    res = ProphetForecaster(
                        interval_width=0.80,
                        weekly_seasonality=True,
                        yearly_seasonality=False,
                        fourier_order=fo,
                        changepoint_prior_scale=cps,
                    ).fit_predict(pre.dates, pre.values, horizon=horizon)
                    lat_ms = (time.perf_counter() - t0) * 1000.0

                    y_pred = [pt.predicted for pt in res.future_points]
                    cov = (
                        sum(
                            1
                            for pt, yt in zip(res.future_points, y_true)
                            if pt.lower_bound <= yt <= pt.upper_bound
                        )
                        / horizon
                    )
                    m_out = evaluate_method_metrics(
                        y_true=y_true,
                        y_pred=y_pred,
                        method_name=f"Prophet(cps={cps},fo={fo})",
                        method_type="MODEL",
                        evaluation_start_date=cutoff + timedelta(days=1),
                        evaluation_end_date=cutoff + timedelta(days=horizon),
                    )
                    rows.append(
                        {
                            "rmse": m_out.rmse,
                            "mae": m_out.mae,
                            "mape": m_out.mape,
                            "p80_coverage": cov,
                            "latency_ms": lat_ms,
                        }
                    )
            cell_summary = _summarize_metrics(rows)
            cell_summary["changepoint_prior_scale"] = cps
            cell_summary["fourier_order"] = fo
            cell_summary["is_production_default"] = cps == 0.05 and fo == 3
            grid_results.append(cell_summary)
            print(
                f"  [F3] cps={cps}, fourier={fo}: MAE={cell_summary['mae_mean']}, "
                f"RMSE={cell_summary['rmse_mean']}, lat={cell_summary['latency_ms_mean']}ms"
            )

    best_by_mae = min(grid_results, key=lambda r: r["mae_mean"])
    prod_cell = next(r for r in grid_results if r["is_production_default"])
    return {
        "status": "COMPLETED",
        "series_count": len(selected_ids),
        "horizon": horizon,
        "grid": grid_results,
        "best_by_mae": best_by_mae,
        "production_default": prod_cell,
    }


def run_f4(workers_list: list[int]) -> dict[str, Any]:
    csv_path = PROCESSED_DIR / "store_item_100.csv"
    if not csv_path.exists():
        print("[F4] Bo qua vi thieu data/processed/store_item_100.csv")
        return {"status": "SKIPPED_MISSING_RAW_CSV", "file": str(csv_path)}

    print(
        f"\n=== Experiment F4: Batch Concurrency Scaling (100 series, workers={workers_list}) ==="
    )
    series_map = _load_csv_series(csv_path)
    horizon = 14
    tasks: list[tuple[str, list[tuple[date, float]], int]] = [
        (
            sid,
            [(o.demand_date, o.fulfilled_quantity) for o in entry["observations"]],
            horizon,
        )
        for sid, entry in sorted(series_map.items())
    ]

    runs: list[dict[str, Any]] = []
    baseline_wall: float | None = None

    for w in workers_list:
        t0 = time.perf_counter()
        if w <= 1:
            results = [_run_f4_worker(t) for t in tasks]
        else:
            with concurrent.futures.ProcessPoolExecutor(max_workers=w) as ex:
                results = list(ex.map(_run_f4_worker, tasks))
        wall_s = time.perf_counter() - t0
        if baseline_wall is None:
            baseline_wall = wall_s

        per_series_ms = [r[1] for r in results]
        fallback_cnt = sum(1 for r in results if r[2])
        speedup = baseline_wall / wall_s if wall_s > 0 else 0.0
        entry = {
            "workers": w,
            "series_count": len(tasks),
            "wall_time_s": round(wall_s, 3),
            "throughput_series_per_s": round(len(tasks) / wall_s, 2) if wall_s > 0 else 0.0,
            "speedup": round(speedup, 2),
            "p50_ms": round(statistics.median(per_series_ms), 2),
            "p95_ms": round(_percentile(per_series_ms, 95), 2),
            "p99_ms": round(_percentile(per_series_ms, 99), 2),
            "fallback_count": fallback_cnt,
            "meets_nfr_ai_003_60s": wall_s <= 60.0,
        }
        runs.append(entry)
        print(
            f"  [F4] workers={w}: wall={entry['wall_time_s']}s, "
            f"throughput={entry['throughput_series_per_s']} series/s, "
            f"speedup={entry['speedup']}x, NFR-AI-003(<=60s)={entry['meets_nfr_ai_003_60s']}"
        )

    return {
        "status": "COMPLETED",
        "sla_target_seconds": 60.0,
        "runs": runs,
    }


def generate_charts(results: dict[str, Any]) -> list[str]:
    CHARTS_DIR.mkdir(parents=True, exist_ok=True)
    generated: list[str] = []

    f1 = results.get("f1", {})
    if f1.get("status") == "COMPLETED":
        fig, axes = plt.subplots(1, 2, figsize=(12, 5), dpi=300)
        methods = [
            "Meta Prophet (Prod)",
            "Meta Prophet (+Yearly)",
            "Seasonal Naive 7",
            "Moving Average 7",
            "Naive",
        ]
        short_labels = ["Prophet\n(Prod)", "Prophet\n(+Yearly)", "Seasonal\nNaive 7", "MA-7", "Naive"]
        x = np.arange(len(methods))
        width = 0.36
        for ax, metric_key, title in [
            (axes[0], "rmse_mean", "Mean RMSE (thap hon la tot hon)"),
            (axes[1], "mae_mean", "Mean MAE (thap hon la tot hon)"),
        ]:
            vals_7 = [f1["horizons"]["7"]["methods"][m][metric_key] for m in methods]
            vals_14 = [f1["horizons"]["14"]["methods"][m][metric_key] for m in methods]
            b1 = ax.bar(x - width / 2, vals_7, width, label="Horizon 7d", color="#2563eb")
            b2 = ax.bar(x + width / 2, vals_14, width, label="Horizon 14d", color="#10b981")
            ax.bar_label(b1, fmt="%.2f", fontsize=8, padding=2)
            ax.bar_label(b2, fmt="%.2f", fontsize=8, padding=2)
            ax.set_xticks(x)
            ax.set_xticklabels(short_labels, fontsize=8)
            ax.set_title(title, fontsize=10, fontweight="bold")
            ax.grid(axis="y", linestyle="--", alpha=0.35)
            ax.legend(fontsize=8)
        fig.suptitle(
            "F1: Store Item Demand (50 series x 4 rolling cutoffs) - Model Comparison",
            fontsize=12,
            fontweight="bold",
        )
        fig.tight_layout()
        out = CHARTS_DIR / "f1_model_comparison.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    f2 = results.get("f2", {})
    m5 = f2.get("m5_regimes", {})
    if m5.get("status") == "COMPLETED":
        groups = list(m5["groups"].keys())
        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 4.8), dpi=300)
        x = np.arange(len(groups))
        w = 0.26
        pipe_rmse = [m5["groups"][g]["pipeline"]["rmse_mean"] for g in groups]
        ma7_rmse = [m5["groups"][g]["ma7"]["rmse_mean"] for g in groups]
        sn7_rmse = [m5["groups"][g]["seasonal_naive_7"]["rmse_mean"] for g in groups]
        b1 = ax1.bar(x - w, pipe_rmse, w, label="LogiX Pipeline", color="#2563eb")
        b2 = ax1.bar(x, ma7_rmse, w, label="MA-7", color="#f59e0b")
        b3 = ax1.bar(x + w, sn7_rmse, w, label="Seasonal Naive 7", color="#64748b")
        ax1.bar_label(b1, fmt="%.2f", fontsize=8)
        ax1.bar_label(b2, fmt="%.2f", fontsize=8)
        ax1.bar_label(b3, fmt="%.2f", fontsize=8)
        ax1.set_xticks(x)
        ax1.set_xticklabels(groups, fontsize=8)
        ax1.set_title("RMSE theo che do nhom M5 (CA_1)", fontsize=10, fontweight="bold")
        ax1.grid(axis="y", linestyle="--", alpha=0.35)
        ax1.legend(fontsize=8)

        fb_rates = [m5["groups"][g]["fallback_rate_pct"] for g in groups]
        bf = ax2.bar(x, fb_rates, width=0.5, color="#ef4444")
        ax2.bar_label(bf, fmt="%.1f%%", fontsize=9)
        ax2.set_xticks(x)
        ax2.set_xticklabels(groups, fontsize=8)
        ax2.set_ylim(0, 110)
        ax2.set_title("Ty le kich hoat Fallback (%) theo nhom M5", fontsize=10, fontweight="bold")
        ax2.grid(axis="y", linestyle="--", alpha=0.35)
        fig.suptitle("F2: M5 CA_1 Multi-Regime Behavior & Fallback Triggering", fontsize=12, fontweight="bold")
        fig.tight_layout()
        out = CHARTS_DIR / "f2_m5_regime_comparison.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    f3 = results.get("f3", {})
    if f3.get("status") == "COMPLETED":
        cps_vals = [0.01, 0.05, 0.25]
        fo_vals = [3, 5, 7]
        mat = np.zeros((len(cps_vals), len(fo_vals)))
        lookup = {
            (r["changepoint_prior_scale"], r["fourier_order"]): r["mae_mean"]
            for r in f3["grid"]
        }
        for i, cps in enumerate(cps_vals):
            for j, fo in enumerate(fo_vals):
                mat[i, j] = lookup[(cps, fo)]

        fig, ax = plt.subplots(figsize=(6.5, 5), dpi=300)
        im = ax.imshow(mat, cmap="YlGnBu")
        ax.set_xticks(np.arange(len(fo_vals)))
        ax.set_xticklabels([str(v) for v in fo_vals])
        ax.set_yticks(np.arange(len(cps_vals)))
        ax.set_yticklabels([str(v) for v in cps_vals])
        ax.set_xlabel("fourier_order", fontweight="bold")
        ax.set_ylabel("changepoint_prior_scale", fontweight="bold")
        ax.set_title("F3: Mean MAE Heatmap (15 series, H=14d)", fontweight="bold")
        for i, cps in enumerate(cps_vals):
            for j, fo in enumerate(fo_vals):
                tag = " (Prod)" if cps == 0.05 and fo == 3 else ""
                ax.text(
                    j,
                    i,
                    f"{mat[i, j]:.3f}{tag}",
                    ha="center",
                    va="center",
                    color="black" if mat[i, j] < mat.mean() else "white",
                    fontsize=9,
                    fontweight="bold" if tag else "normal",
                )
        fig.colorbar(im, ax=ax, label="Mean MAE")
        fig.tight_layout()
        out = CHARTS_DIR / "f3_hyperparam_heatmap.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    f4 = results.get("f4", {})
    if f4.get("status") == "COMPLETED":
        runs = f4["runs"]
        workers = [r["workers"] for r in runs]
        wall = [r["wall_time_s"] for r in runs]
        speedup = [r["speedup"] for r in runs]

        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 4.5), dpi=300)
        ax1.plot(workers, wall, marker="o", linewidth=2, color="#2563eb", label="Wall time (s)")
        ax1.axhline(60.0, linestyle="--", color="#ef4444", label="NFR-AI-003 SLA (60s)")
        for w, t in zip(workers, wall):
            ax1.annotate(f"{t:.1f}s", (w, t), textcoords="offset points", xytext=(0, 8), ha="center", fontsize=8)
        ax1.set_xticks(workers)
        ax1.set_xlabel("Workers")
        ax1.set_ylabel("Wall-clock time (s)")
        ax1.set_title("Thoi gian chay Batch 100 series", fontweight="bold")
        ax1.grid(True, linestyle="--", alpha=0.35)
        ax1.legend(fontsize=8)

        ax2.plot(workers, speedup, marker="s", linewidth=2, color="#10b981", label="Observed speedup")
        ax2.plot(workers, workers, linestyle=":", color="#94a3b8", label="Ideal linear")
        for w, s in zip(workers, speedup):
            ax2.annotate(f"{s:.2f}x", (w, s), textcoords="offset points", xytext=(0, 8), ha="center", fontsize=8)
        ax2.set_xticks(workers)
        ax2.set_xlabel("Workers")
        ax2.set_ylabel("Speedup (x)")
        ax2.set_title("Speedup theo so Process Workers", fontweight="bold")
        ax2.grid(True, linestyle="--", alpha=0.35)
        ax2.legend(fontsize=8)

        fig.suptitle("F4: Batch Forecast Latency & Concurrency Scaling (100 series)", fontsize=12, fontweight="bold")
        fig.tight_layout()
        out = CHARTS_DIR / "f4_batch_scaling.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    return generated


def render_markdown_report(
    env_info: dict[str, Any], results: dict[str, Any], charts: list[str]
) -> str:
    lines: list[str] = [
        "# Bao cao Benchmark: Demand Forecasting Engine (LogiX)",
        "",
        f"- **Thoi diem chay (UTC):** `{env_info['timestamp_utc']}`",
        f"- **OS / CPU:** `{env_info['os']}` | `{env_info['cpu_count']} logical cores`",
        f"- **Python / Prophet:** `{env_info['python_version']}` | `prophet {env_info.get('prophet_version', 'unknown')}`",
        "",
        "## 1. Tong quan ket qua",
        "",
    ]

    f1 = results.get("f1", {})
    lines.append("## 2. Experiment F1 — Store Item Demand (50 series x 4 rolling cutoffs)")
    lines.append("")
    if f1.get("status") != "COMPLETED":
        lines.append(f"- Trang thai: `{f1.get('status', 'NOT_SELECTED')}` (can tai `train.csv` va chay prepare script).")
    else:
        for h_str in ("7", "14"):
            h_data = f1["horizons"][h_str]
            lines.extend(
                [
                    f"### Horizon {h_str} ngay",
                    "",
                    f"- **Win Rate (Prophet Prod vs Seasonal Naive 7):** `{h_data['win_rate_prod_vs_snaive_pct']}%`",
                    f"- **Win Rate (Prophet Prod vs Moving Average 7):** `{h_data['win_rate_prod_vs_ma7_pct']}%`",
                    "",
                    "| Phuong phap | Mean RMSE | Mean MAE | Mean MAPE (%) | P80 Coverage | Mean Latency (ms) |",
                    "|---|---:|---:|---:|---:|---:|",
                ]
            )
            for m_name, m_stats in h_data["methods"].items():
                lines.append(
                    f"| {m_name} | {m_stats.get('rmse_mean')} | {m_stats.get('mae_mean')} | "
                    f"{m_stats.get('mape_mean')} | {m_stats.get('p80_coverage')} | {m_stats.get('latency_ms_mean')} |"
                )
            lines.append("")
        if "f1_model_comparison.png" in charts:
            lines.append("![F1 Model Comparison](charts/f1_model_comparison.png)")
            lines.append("")

    f2 = results.get("f2", {})
    lines.append("## 3. Experiment F2 — M5 Regimes & 10 Deterministic Edge Cases")
    lines.append("")
    ec = f2.get("edge_cases", {})
    lines.append(
        f"### 3.1 Edge Cases (`edge_cases.json`): `{ec.get('passed', 0)}/{ec.get('total', 0)} PASSED`"
    )
    lines.append("")
    if ec.get("cases"):
        lines.extend(
            [
                "| Series ID | Mo ta | Expected Fallback | Actual Fallback | Reason | Result |",
                "|---|---|---:|---:|---|---|",
            ]
        )
        for c in ec["cases"]:
            badge = "PASS" if c["passed"] else "FAIL"
            lines.append(
                f"| `{c['series_id']}` | {c['description']} | {c['expected_fallback']} | "
                f"{c['actual_used_fallback']} | `{c['actual_reason']}` | **{badge}** |"
            )
        lines.append("")

    m5 = f2.get("m5_regimes", {})
    lines.append("### 3.2 M5 Forecasting Accuracy (CA_1, 20 series)")
    lines.append("")
    if m5.get("status") != "COMPLETED":
        lines.append(f"- Trang thai M5: `{m5.get('status')}`.")
    else:
        lines.extend(
            [
                "| Nhom du lieu | So series | Fallback Rate (%) | Pipeline RMSE | Pipeline MAE | MA-7 RMSE | Seasonal Naive 7 RMSE |",
                "|---|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for grp_name, g in m5["groups"].items():
            lines.append(
                f"| `{grp_name}` | {g['series_count']} | {g['fallback_rate_pct']}% | "
                f"{g['pipeline'].get('rmse_mean')} | {g['pipeline'].get('mae_mean')} | "
                f"{g['ma7'].get('rmse_mean')} | {g['seasonal_naive_7'].get('rmse_mean')} |"
            )
        lines.append("")
        if "f2_m5_regime_comparison.png" in charts:
            lines.append("![F2 M5 Regimes](charts/f2_m5_regime_comparison.png)")
            lines.append("")

    f3 = results.get("f3", {})
    lines.append("## 4. Experiment F3 — Hyperparameter Sensitivity Grid (3x3)")
    lines.append("")
    if f3.get("status") != "COMPLETED":
        lines.append(f"- Trang thai: `{f3.get('status', 'NOT_SELECTED')}`.")
    else:
        prod = f3["production_default"]
        best = f3["best_by_mae"]
        lines.extend(
            [
                f"- **Production Default (`cps=0.05, fourier=3`):** MAE=`{prod['mae_mean']}`, RMSE=`{prod['rmse_mean']}`, Latency=`{prod['latency_ms_mean']}ms`",
                f"- **Best by MAE (`cps={best['changepoint_prior_scale']}, fourier={best['fourier_order']}`):** MAE=`{best['mae_mean']}`, RMSE=`{best['rmse_mean']}`, Latency=`{best['latency_ms_mean']}ms`",
                "",
                "| `changepoint_prior_scale` | `fourier_order` | Mean MAE | Mean RMSE | P80 Coverage | Mean Latency (ms) | Default |",
                "|---:|---:|---:|---:|---:|---:|---|",
            ]
        )
        for cell in f3["grid"]:
            mark = "Prod" if cell["is_production_default"] else ""
            lines.append(
                f"| {cell['changepoint_prior_scale']} | {cell['fourier_order']} | "
                f"{cell['mae_mean']} | {cell['rmse_mean']} | {cell['p80_coverage']} | "
                f"{cell['latency_ms_mean']} | {mark} |"
            )
        lines.append("")
        if "f3_hyperparam_heatmap.png" in charts:
            lines.append("![F3 Hyperparameter Heatmap](charts/f3_hyperparam_heatmap.png)")
            lines.append("")

    f4 = results.get("f4", {})
    lines.append("## 5. Experiment F4 — Batch Concurrency & SLA (`NFR-AI-003` <= 60s)")
    lines.append("")
    if f4.get("status") != "COMPLETED":
        lines.append(f"- Trang thai: `{f4.get('status', 'NOT_SELECTED')}`.")
    else:
        lines.extend(
            [
                "| Workers | Series | Wall Time (s) | Throughput (series/s) | Speedup | P50 (ms) | P95 (ms) | Dat NFR-AI-003 (<=60s) |",
                "|---:|---:|---:|---:|---:|---:|---:|---|",
            ]
        )
        for r in f4["runs"]:
            sla = "PASS" if r["meets_nfr_ai_003_60s"] else "FAIL"
            lines.append(
                f"| {r['workers']} | {r['series_count']} | {r['wall_time_s']} | "
                f"{r['throughput_series_per_s']} | {r['speedup']}x | {r['p50_ms']} | {r['p95_ms']} | **{sla}** |"
            )
        lines.append("")
        if "f4_batch_scaling.png" in charts:
            lines.append("![F4 Batch Scaling](charts/f4_batch_scaling.png)")
            lines.append("")

    return "\n".join(lines) + "\n"


def _collect_environment() -> dict[str, Any]:
    try:
        import prophet

        prophet_ver = getattr(prophet, "__version__", "unknown")
    except Exception:
        prophet_ver = "unknown"

    return {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "os": f"{platform.system()} {platform.release()}",
        "machine": platform.machine(),
        "python_version": platform.python_version(),
        "cpu_count": os.cpu_count(),
        "prophet_version": prophet_ver,
        "pandas_version": pd.__version__,
        "numpy_version": np.__version__,
    }


def main() -> int:
    _suppress_noisy_loggers()
    parser = argparse.ArgumentParser(
        description="Run LogiX Demand Forecasting benchmarks (F1-F4)."
    )
    parser.add_argument(
        "--experiments",
        default="f1,f2,f3,f4",
        help="Comma-separated experiments to run (default: f1,f2,f3,f4)",
    )
    parser.add_argument(
        "--workers",
        default="1,2,4,8",
        help="Comma-separated worker counts for F4 (default: 1,2,4,8)",
    )
    parser.add_argument(
        "--no-charts",
        action="store_true",
        help="Skip generating PNG charts",
    )
    args = parser.parse_args()

    selected = {x.strip().lower() for x in args.experiments.split(",") if x.strip()}
    workers_list = [int(w.strip()) for w in args.workers.split(",") if w.strip()]

    DOCS_DIR.mkdir(parents=True, exist_ok=True)
    env_info = _collect_environment()
    results: dict[str, Any] = {}

    if "f1" in selected:
        results["f1"] = run_f1()
    if "f2" in selected:
        results["f2"] = run_f2()
    if "f3" in selected:
        results["f3"] = run_f3()
    if "f4" in selected:
        results["f4"] = run_f4(workers_list)

    charts: list[str] = []
    if not args.no_charts:
        charts = generate_charts(results)

    (DOCS_DIR / "environment.json").write_text(
        json.dumps(env_info, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (DOCS_DIR / "forecast_benchmark_results.json").write_text(
        json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    report_md = render_markdown_report(env_info, results, charts)
    (DOCS_DIR / "FORECAST-BENCHMARK-REPORT.md").write_text(
        report_md, encoding="utf-8"
    )

    print(f"\n[Done] Bao cao da duoc luu tai: {DOCS_DIR}")
    if charts:
        print(f"  Charts ({len(charts)}): {', '.join(charts)}")

    ec = results.get("f2", {}).get("edge_cases", {})
    if ec and ec.get("failed", 0) > 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
