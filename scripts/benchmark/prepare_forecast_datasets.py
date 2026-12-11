"""
ETL & Preprocessing Script for LogiX Demand Forecasting Scientific Benchmark.

Extracts fixed, reproducible subsets (`seed=42`) from:
1. Kaggle Store Item Demand Forecasting (`raw/train.csv`)
   -> `processed/store_item_50.csv` (5 stores x 10 items x 365 days)
   -> `processed/store_item_100.csv` (10 stores x 10 items x 180 days)
2. Kaggle M5 Forecasting Walmart (`raw/sales_train_validation.csv` + `raw/calendar.csv`)
   -> `processed/m5_ca1_20.csv` (20 CA_1 series x 180 days: 10 dense FOODS_3, 5 moderate sparse, 5 extreme sparse)
3. Synthetic Edge-Case Suite (always generated)
   -> `processed/edge_cases.json` (10 edge cases verifying fallback, clamping, gaps, spikes)

Writes `processed/manifest.json` with SHA-256 hashes, row/series counts, and date bounds.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

SEED = 42


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def process_store_item(raw_dir: Path, processed_dir: Path, seed: int = SEED) -> dict[str, Any]:
    train_csv = raw_dir / "train.csv"
    if not train_csv.exists():
        print(
            f"[SKIP] Chưa thấy '{train_csv}'. "
            "Tải 'train.csv' từ Kaggle Store Item Demand Forecasting rồi đặt vào thư mục raw/."
        )
        return {
            "store_item_50": {
                "status": "MISSING_RAW_CSV",
                "expected_raw": str(train_csv),
                "series_count": 0,
                "row_count": 0,
            },
            "store_item_100": {
                "status": "MISSING_RAW_CSV",
                "expected_raw": str(train_csv),
                "series_count": 0,
                "row_count": 0,
            },
        }

    print(f"[INFO] Đang đọc Store Item Demand từ '{train_csv}'...")
    df = pd.read_csv(train_csv)
    required_cols = {"date", "store", "item", "sales"}
    missing = required_cols - set(df.columns)
    if missing:
        raise ValueError(f"train.csv thiếu cột bắt buộc: {sorted(missing)}")

    df["date"] = pd.to_datetime(df["date"]).dt.date
    df["store"] = df["store"].astype(int)
    df["item"] = df["item"].astype(int)
    df["sales"] = pd.to_numeric(df["sales"], errors="raise").astype(float)

    max_date: date = df["date"].max()
    all_stores = sorted(df["store"].unique().tolist())
    all_items = sorted(df["item"].unique().tolist())

    rng = np.random.default_rng(seed)

    # 1. store_item_50: 5 stores x 10 items x last 365 days
    stores_5 = sorted(rng.choice(all_stores, size=min(5, len(all_stores)), replace=False).tolist())
    items_10 = sorted(rng.choice(all_items, size=min(10, len(all_items)), replace=False).tolist())
    start_365 = max_date - timedelta(days=364)

    df50 = df[
        df["store"].isin(stores_5)
        & df["item"].isin(items_10)
        & (df["date"] >= start_365)
        & (df["date"] <= max_date)
    ].copy()
    df50["series_id"] = df50.apply(lambda r: f"S{int(r['store']):02d}_I{int(r['item']):02d}", axis=1)
    df50 = df50[["series_id", "store", "item", "date", "sales"]].sort_values(["series_id", "date"])

    out_50 = processed_dir / "store_item_50.csv"
    df50.to_csv(out_50, index=False, encoding="utf-8")

    # 2. store_item_100: 10 stores x 10 items x last 180 days
    stores_10 = sorted(rng.choice(all_stores, size=min(10, len(all_stores)), replace=False).tolist())
    start_180 = max_date - timedelta(days=179)

    df100 = df[
        df["store"].isin(stores_10)
        & df["item"].isin(items_10)
        & (df["date"] >= start_180)
        & (df["date"] <= max_date)
    ].copy()
    df100["series_id"] = df100.apply(lambda r: f"S{int(r['store']):02d}_I{int(r['item']):02d}", axis=1)
    df100 = df100[["series_id", "store", "item", "date", "sales"]].sort_values(["series_id", "date"])

    out_100 = processed_dir / "store_item_100.csv"
    df100.to_csv(out_100, index=False, encoding="utf-8")

    print(
        f"[OK] Store Item -> store_item_50.csv ({df50['series_id'].nunique()} chuỗi, {len(df50)} dòng), "
        f"store_item_100.csv ({df100['series_id'].nunique()} chuỗi, {len(df100)} dòng)"
    )

    return {
        "store_item_50": {
            "status": "READY",
            "file": str(out_50),
            "sha256": sha256_file(out_50),
            "source_sha256": sha256_file(train_csv),
            "series_count": int(df50["series_id"].nunique()),
            "row_count": int(len(df50)),
            "start_date": start_365.isoformat(),
            "end_date": max_date.isoformat(),
            "avg_zero_ratio": round(float((df50["sales"] == 0).mean()), 4),
        },
        "store_item_100": {
            "status": "READY",
            "file": str(out_100),
            "sha256": sha256_file(out_100),
            "source_sha256": sha256_file(train_csv),
            "series_count": int(df100["series_id"].nunique()),
            "row_count": int(len(df100)),
            "start_date": start_180.isoformat(),
            "end_date": max_date.isoformat(),
            "avg_zero_ratio": round(float((df100["sales"] == 0).mean()), 4),
        },
    }


def process_m5_subset(raw_dir: Path, processed_dir: Path) -> dict[str, Any]:
    sales_csv = raw_dir / "sales_train_validation.csv"
    cal_csv = raw_dir / "calendar.csv"

    if not sales_csv.exists() or not cal_csv.exists():
        missing_names = [p.name for p in (sales_csv, cal_csv) if not p.exists()]
        print(
            f"[SKIP] Chưa thấy {', '.join(missing_names)} trong '{raw_dir}'. "
            "Tải từ Kaggle M5 Forecasting - Accuracy để chạy benchmark M5."
        )
        return {
            "m5_ca1_20": {
                "status": "MISSING_RAW_CSV",
                "expected_raw": [str(sales_csv), str(cal_csv)],
                "series_count": 0,
                "row_count": 0,
            }
        }

    print(f"[INFO] Đang đọc header M5 từ '{sales_csv}' (tối ưu bộ nhớ chỉ nạp 180 ngày cuối)...")
    header_cols = pd.read_csv(sales_csv, nrows=0).columns.tolist()
    required_meta = ["item_id", "dept_id", "cat_id", "store_id", "state_id"]
    missing_meta = set(required_meta) - set(header_cols)
    if missing_meta:
        raise ValueError(f"sales_train_validation.csv thiếu cột: {sorted(missing_meta)}")

    d_cols = [c for c in header_cols if c.startswith("d_")]
    if len(d_cols) < 180:
        raise ValueError(f"M5 chỉ có {len(d_cols)} cột ngày (< 180).")
    last_180_cols = d_cols[-180:]

    has_id = "id" in header_cols
    read_meta = (["id"] if has_id else []) + required_meta
    df_m5 = pd.read_csv(sales_csv, usecols=read_meta + last_180_cols)
    if not has_id:
        df_m5["id"] = (
            df_m5["item_id"].astype(str)
            + "_"
            + df_m5["store_id"].astype(str)
            + "_validation"
        )
    df_ca1 = df_m5[df_m5["store_id"] == "CA_1"].copy()
    if df_ca1.empty:
        raise ValueError("Không tìm thấy dữ liệu store_id == 'CA_1' trong file M5.")

    vals = df_ca1[last_180_cols].to_numpy(dtype=np.float64)
    df_ca1["zero_ratio"] = (vals == 0).mean(axis=1)
    df_ca1["mean_sales"] = vals.mean(axis=1)

    # 1. 10 dense SKUs from FOODS_3 (zero_ratio < 0.20, highest mean_sales)
    foods_dense = df_ca1[
        (df_ca1["dept_id"] == "FOODS_3") & (df_ca1["zero_ratio"] < 0.20)
    ].sort_values(["zero_ratio", "mean_sales"], ascending=[True, False])
    if len(foods_dense) < 10:
        foods_dense = df_ca1[df_ca1["dept_id"] == "FOODS_3"].sort_values(
            ["zero_ratio", "mean_sales"], ascending=[True, False]
        )
    picked_dense = foods_dense.head(10).copy()
    picked_dense["group"] = "DENSE_FOODS_3"

    # 2. 5 moderately sparse SKUs from HOBBIES_1 / HOUSEHOLD_1 (0.40 <= zero_ratio <= 0.80)
    sparse_pool = df_ca1[df_ca1["dept_id"].isin(["HOBBIES_1", "HOUSEHOLD_1"])]
    mod_candidates = sparse_pool[
        (sparse_pool["zero_ratio"] >= 0.40) & (sparse_pool["zero_ratio"] <= 0.80)
    ].sort_values(["mean_sales", "id"], ascending=[False, True])
    if len(mod_candidates) < 5:
        mod_candidates = sparse_pool[sparse_pool["zero_ratio"] <= 0.84].sort_values(
            ["zero_ratio", "mean_sales"], ascending=[False, False]
        )
    picked_mod = mod_candidates.head(5).copy()
    picked_mod["group"] = "SPARSE_MODERATE"

    # 3. 5 extreme sparse SKUs from HOBBIES_1 / HOUSEHOLD_1 (zero_ratio >= 0.86, nonzero >= 1)
    ext_candidates = sparse_pool[
        (sparse_pool["zero_ratio"] >= 0.86) & (sparse_pool["mean_sales"] > 0.0)
    ].sort_values(["zero_ratio", "id"], ascending=[True, True])
    if len(ext_candidates) < 5:
        ext_candidates = sparse_pool[sparse_pool["zero_ratio"] >= 0.85].sort_values(
            ["zero_ratio", "id"], ascending=[True, True]
        )
    picked_ext = ext_candidates.head(5).copy()
    picked_ext["group"] = "SPARSE_EXTREME"

    selected = pd.concat([picked_dense, picked_mod, picked_ext], ignore_index=True)

    # Map d_* -> real YYYY-MM-DD dates from calendar.csv
    cal_header = pd.read_csv(cal_csv, nrows=0).columns.tolist()
    if "d" in cal_header:
        cal_df = pd.read_csv(cal_csv, usecols=["d", "date"])
    else:
        cal_df = pd.read_csv(cal_csv, usecols=["date"])
        cal_df["d"] = [f"d_{i}" for i in range(1, len(cal_df) + 1)]
    d_to_date = dict(zip(cal_df["d"], pd.to_datetime(cal_df["date"]).dt.strftime("%Y-%m-%d")))

    melted = selected.melt(
        id_vars=["id", "group", "item_id", "dept_id", "store_id"],
        value_vars=last_180_cols,
        var_name="d",
        value_name="sales",
    )
    melted["date"] = melted["d"].map(d_to_date)
    melted = melted.dropna(subset=["date"]).rename(columns={"id": "series_id"})
    melted["sales"] = melted["sales"].astype(float)
    melted = melted[["series_id", "group", "item_id", "dept_id", "store_id", "date", "sales"]].sort_values(
        ["group", "series_id", "date"]
    )

    out_m5 = processed_dir / "m5_ca1_20.csv"
    melted.to_csv(out_m5, index=False, encoding="utf-8")

    print(
        f"[OK] M5 Subset -> m5_ca1_20.csv ({melted['series_id'].nunique()} chuỗi, {len(melted)} dòng; "
        f"zero_ratio TB = {(melted['sales'] == 0).mean():.2%})"
    )

    return {
        "m5_ca1_20": {
            "status": "READY",
            "file": str(out_m5),
            "sha256": sha256_file(out_m5),
            "source_sha256": {
                "sales_train_validation": sha256_file(sales_csv),
                "calendar": sha256_file(cal_csv),
            },
            "series_count": int(melted["series_id"].nunique()),
            "row_count": int(len(melted)),
            "start_date": str(melted["date"].min()),
            "end_date": str(melted["date"].max()),
            "avg_zero_ratio": round(float((melted["sales"] == 0).mean()), 4),
            "groups": {
                grp: int(melted[melted["group"] == grp]["series_id"].nunique())
                for grp in ["DENSE_FOODS_3", "SPARSE_MODERATE", "SPARSE_EXTREME"]
            },
        }
    }


def _date_seq(end_dt: date, days: int) -> list[str]:
    start = end_dt - timedelta(days=days - 1)
    return [(start + timedelta(days=i)).isoformat() for i in range(days)]


def generate_edge_cases(processed_dir: Path) -> dict[str, Any]:
    end_dt = date(2026, 11, 30)
    cases: list[dict[str, Any]] = []

    def add_case(
        series_id: str,
        description: str,
        expected_fallback: bool,
        expected_reason_prefix: str | None,
        dates: list[str],
        values: list[float],
    ) -> None:
        cases.append(
            {
                "series_id": series_id,
                "description": description,
                "expected_fallback": expected_fallback,
                "expected_reason_prefix": expected_reason_prefix,
                "observations": [
                    {"demand_date": d, "fulfilled_quantity": float(v)}
                    for d, v in zip(dates, values, strict=True)
                ],
            }
        )

    # 1-3: Short history (< 14 days)
    add_case("EDGE_SHORT_5D", "Chuỗi cực ngắn 5 ngày (< 14)", True, "INSUFFICIENT_HISTORY_LT_14_DAYS", _date_seq(end_dt, 5), [12.0, 15.0, 11.0, 18.0, 14.0])
    add_case("EDGE_SHORT_10D", "Chuỗi ngắn 10 ngày (< 14)", True, "INSUFFICIENT_HISTORY_LT_14_DAYS", _date_seq(end_dt, 10), [20.0 + (i % 4) * 3 for i in range(10)])
    add_case("EDGE_SHORT_13D", "Chuỗi sát ngưỡng 13 ngày (< 14)", True, "INSUFFICIENT_HISTORY_LT_14_DAYS", _date_seq(end_dt, 13), [25.0 + (i % 5) * 2 for i in range(13)])

    # 4-6: Extreme sparsity (> 85% zeros or < 4 non-zero days)
    z88 = [0.0] * 34
    for idx in (3, 11, 22, 31):
        z88[idx] = 18.0
    add_case("EDGE_ZERO_88PCT", "34 ngày với ~88.2% số 0 (> 85%)", True, "EXTREME_ZERO_SPARSITY", _date_seq(end_dt, 34), z88)

    z95 = [0.0] * 40
    for idx in (8, 29):
        z95[idx] = 25.0
    add_case("EDGE_ZERO_95PCT", "40 ngày chỉ 2 ngày dương (95% số 0)", True, "EXTREME_ZERO_SPARSITY", _date_seq(end_dt, 40), z95)

    add_case("EDGE_ALL_ZEROS_30D", "30 ngày toàn 0 (không phát sinh đơn)", True, "EXTREME_ZERO_SPARSITY", _date_seq(end_dt, 30), [0.0] * 30)

    # 7: Calendar gaps (raw 10 records scattered over 28 calendar days -> zero-filled to 28 days, 10 nonzero -> runs Prophet!)
    full_28 = _date_seq(end_dt, 28)
    sparse_indices = [0, 3, 6, 9, 12, 15, 18, 21, 24, 27]
    add_case(
        "EDGE_CALENDAR_GAPS_28D",
        "10 bản ghi rải rác trên 28 ngày lịch (kiểm tra fill_missing_dates)",
        False,
        None,
        [full_28[i] for i in sparse_indices],
        [30.0 + i for i in range(len(sparse_indices))],
    )

    # 8: Negative raw values -> clamped to >= 0 by preprocessor
    neg_vals = [15.0 + (i % 5) * 2 for i in range(30)]
    neg_vals[5] = -12.0
    neg_vals[19] = -4.5
    add_case("EDGE_NEGATIVE_CLAMP_30D", "30 ngày có giá trị âm thô (kiểm tra clamp >= 0)", False, None, _date_seq(end_dt, 30), neg_vals)

    # 9: Extreme 10x outlier spike -> Prophet still produces finite non-negative predictions
    spike_vals = [22.0 + (i % 7) * 2.5 for i in range(45)]
    spike_vals[22] = 240.0
    add_case("EDGE_SPIKE_10X_45D", "45 ngày có đột biến đỉnh 10x tại giữa chuỗi", False, None, _date_seq(end_dt, 45), spike_vals)

    # 10: Constant flat demand -> zero variance stability check
    add_case("EDGE_CONSTANT_30D", "30 ngày nhu cầu hằng số (= 20.0)", False, None, _date_seq(end_dt, 30), [20.0] * 30)

    out_edge = processed_dir / "edge_cases.json"
    out_edge.write_text(json.dumps(cases, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[OK] Edge Cases -> edge_cases.json ({len(cases)} chuỗi biên)")

    return {
        "edge_cases": {
            "status": "READY",
            "file": str(out_edge),
            "sha256": sha256_file(out_edge),
            "series_count": len(cases),
            "row_count": sum(len(c["observations"]) for c in cases),
        }
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare datasets for LogiX Demand Forecasting Benchmark")
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=Path(__file__).resolve().parent / "data",
        help="Root benchmark data directory containing raw/ and processed/",
    )
    parser.add_argument("--seed", type=int, default=SEED)
    args = parser.parse_args()

    raw_dir = args.data_dir / "raw"
    processed_dir = args.data_dir / "processed"
    raw_dir.mkdir(parents=True, exist_ok=True)
    processed_dir.mkdir(parents=True, exist_ok=True)

    manifest: dict[str, Any] = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "seed": args.seed,
        "raw_dir": str(raw_dir),
        "processed_dir": str(processed_dir),
        "datasets": {},
    }

    manifest["datasets"].update(process_store_item(raw_dir, processed_dir, seed=args.seed))
    manifest["datasets"].update(process_m5_subset(raw_dir, processed_dir))
    manifest["datasets"].update(generate_edge_cases(processed_dir))

    manifest_path = processed_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[OK] Đã ghi manifest tổng hợp tại: {manifest_path}")


if __name__ == "__main__":
    main()
