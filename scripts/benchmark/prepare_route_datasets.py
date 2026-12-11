"""
Prepare deterministic benchmark datasets for Route Optimization (R1-R5):
  1. tphcm_poi_60.json      - Depot + 60 Ho Chi Minh City delivery POIs across 5 zones
                              (CENTER, EAST, WEST, SOUTH, NORTH) with weight, volume, deadlines.
  2. tsplib_instances.json  - 6 standard TSPLIB EUC_2D instances with known global BKS
                              (eil51, berlin52, st70, eil76, pr76, kroA100).
  3. route_edge_cases.json  - 12 deterministic constraint, corridor, fallback & checker edge cases.
  4. manifest.json          - Metadata & SHA-256 checksums.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

BENCHMARK_DIR = Path(__file__).resolve().parent
RAW_DIR = BENCHMARK_DIR / "data" / "routing" / "raw"
PROCESSED_DIR = BENCHMARK_DIR / "data" / "routing" / "processed"

TSPLIB_BASE_URL = "https://raw.githubusercontent.com/mastqe/tsplib/master"
TSPLIB_CATALOG: list[dict[str, Any]] = [
    {"name": "eil51", "expected_dim": 51, "bks": 426, "edge_weight_type": "EUC_2D"},
    {"name": "berlin52", "expected_dim": 52, "bks": 7542, "edge_weight_type": "EUC_2D"},
    {"name": "st70", "expected_dim": 70, "bks": 675, "edge_weight_type": "EUC_2D"},
    {"name": "eil76", "expected_dim": 76, "bks": 538, "edge_weight_type": "EUC_2D"},
    {"name": "pr76", "expected_dim": 76, "bks": 108159, "edge_weight_type": "EUC_2D"},
    {"name": "kroA100", "expected_dim": 100, "bks": 21282, "edge_weight_type": "EUC_2D"},
]

# 60 realistic B2B delivery POIs across Ho Chi Minh City & Thu Duc City (Depot = Tan Binh)
DEPOT_TPHCM = {
    "id": 0,
    "name": "Kho Tổng Tân Bình (Depot)",
    "zone": "DEPOT",
    "lat": 10.8015,
    "lng": 106.6542,
    "weight_kg": 0.0,
    "volume_m3": 0.0,
    "deadline_minutes": 0,
}

# (name, zone, lat, lng)
RAW_TPHCM_STOPS: list[tuple[str, str, float, float]] = [
    # CENTER (Q1, Q3, Q4, Q5, Q10, Phu Nhuan, Binh Thanh) - 18 stops
    ("Quận 1 - Nguyễn Du", "CENTER", 10.7769, 106.7009),
    ("Quận 1 - Bến Nghé (Lê Lợi)", "CENTER", 10.7734, 106.7021),
    ("Quận 1 - Đa Kao (Điện Biên Phủ)", "CENTER", 10.7896, 106.6976),
    ("Quận 1 - Tân Định (Hai Bà Trưng)", "CENTER", 10.7909, 106.6897),
    ("Quận 3 - Trương Định", "CENTER", 10.7812, 106.6845),
    ("Quận 3 - Võ Văn Tần", "CENTER", 10.7745, 106.6868),
    ("Quận 3 - Lê Văn Sỹ", "CENTER", 10.7885, 106.6782),
    ("Quận 4 - Hoàng Diệu", "CENTER", 10.7610, 106.7050),
    ("Quận 4 - Bến Vân Đồn", "CENTER", 10.7652, 106.6978),
    ("Quận 5 - Hải Thượng Lãn Ông", "CENTER", 10.7540, 106.6600),
    ("Quận 5 - Trần Hưng Đạo", "CENTER", 10.7556, 106.6732),
    ("Quận 10 - Lý Thường Kiệt", "CENTER", 10.7725, 106.6690),
    ("Quận 10 - Sư Vạn Hạnh", "CENTER", 10.7712, 106.6662),
    ("Quận 10 - Ba Tháng Hai", "CENTER", 10.7689, 106.6641),
    ("Phú Nhuận - Phan Xích Long", "CENTER", 10.7985, 106.6810),
    ("Phú Nhuận - Hoàng Văn Thụ", "CENTER", 10.7998, 106.6745),
    ("Bình Thạnh - Bạch Đằng", "CENTER", 10.8030, 106.7112),
    ("Bình Thạnh - Xô Viết Nghệ Tĩnh", "CENTER", 10.8076, 106.7155),
    # EAST (TP. Thu Duc: Thao Dien, An Phu, Thu Duc cu, Q9 cu) - 12 stops
    ("Thủ Đức - Võ Văn Ngân", "EAST", 10.8500, 106.7720),
    ("Thủ Đức - Lê Văn Việt (Q9)", "EAST", 10.8460, 106.7920),
    ("Thủ Đức - Thảo Điền", "EAST", 10.8048, 106.7341),
    ("Thủ Đức - An Phú (Mai Chí Thọ)", "EAST", 10.7955, 106.7485),
    ("Thủ Đức - Cát Lái (Đồng Văn Cống)", "EAST", 10.7698, 106.7780),
    ("Thủ Đức - Kha Vạn Cân", "EAST", 10.8358, 106.7458),
    ("Thủ Đức - Đỗ Xuân Hợp", "EAST", 10.8240, 106.7765),
    ("Thủ Đức - Nguyễn Duy Trinh", "EAST", 10.7885, 106.7890),
    ("Thủ Đức - Linh Trung (QL1A)", "EAST", 10.8695, 106.7795),
    ("Thủ Đức - Tăng Nhơn Phú", "EAST", 10.8392, 106.7861),
    ("Thủ Đức - Thạnh Mỹ Lợi", "EAST", 10.7782, 106.7621),
    ("Thủ Đức - Hiệp Bình Chánh", "EAST", 10.8364, 106.7276),
    # WEST (Q6, Q11, Tan Phu, Binh Tan, Tan Binh, Binh Chanh) - 12 stops
    ("Quận 6 - Hậu Giang", "WEST", 10.7480, 106.6350),
    ("Quận 6 - Bình Phú", "WEST", 10.7418, 106.6288),
    ("Quận 11 - Lạc Long Quân", "WEST", 10.7670, 106.6470),
    ("Quận 11 - Minh Phụng", "WEST", 10.7582, 106.6425),
    ("Tân Phú - Lũy Bán Bích", "WEST", 10.7830, 106.6280),
    ("Tân Phú - Tân Kỳ Tân Quý", "WEST", 10.7990, 106.6185),
    ("Bình Tân - Tên Lửa", "WEST", 10.7510, 106.6080),
    ("Bình Tân - Hương Lộ 2", "WEST", 10.7662, 106.5998),
    ("Bình Tân - KCN Tân Tạo", "WEST", 10.7475, 106.5882),
    ("Tân Bình - Trường Chinh", "WEST", 10.8085, 106.6362),
    ("Bình Chánh - Quốc Lộ 1A", "WEST", 10.7150, 106.5920),
    ("Bình Chánh - Nguyễn Văn Linh", "WEST", 10.7128, 106.6485),
    # SOUTH (Q7, Q8, Nha Be) - 9 stops
    ("Quận 7 - Nguyễn Thị Thập", "SOUTH", 10.7380, 106.7150),
    ("Quận 7 - Phú Mỹ Hưng (Nguyễn Lương Bằng)", "SOUTH", 10.7285, 106.7218),
    ("Quận 7 - Huỳnh Tấn Phát (Tân Thuận)", "SOUTH", 10.7492, 106.7315),
    ("Quận 7 - KCX Tân Thuận", "SOUTH", 10.7548, 106.7365),
    ("Quận 8 - Tùng Thiện Vương", "SOUTH", 10.7420, 106.6580),
    ("Quận 8 - Phạm Thế Hiển", "SOUTH", 10.7415, 106.6712),
    ("Quận 8 - Tạ Quang Bửu", "SOUTH", 10.7345, 106.6625),
    ("Nhà Bè - Huỳnh Tấn Phát", "SOUTH", 10.7020, 106.7380),
    ("Nhà Bè - Nguyễn Hữu Thọ", "SOUTH", 10.6952, 106.7095),
    # NORTH (Go Vap, Q12, Hoc Mon) - 9 stops
    ("Gò Vấp - Quang Trung", "NORTH", 10.8350, 106.6660),
    ("Gò Vấp - Phan Văn Trị", "NORTH", 10.8255, 106.6885),
    ("Gò Vấp - Nguyễn Oanh", "NORTH", 10.8408, 106.6780),
    ("Quận 12 - Tô Ký", "NORTH", 10.8580, 106.6190),
    ("Quận 12 - Hà Huy Giáp", "NORTH", 10.8742, 106.6825),
    ("Quận 12 - Lê Văn Khương", "NORTH", 10.8765, 106.6472),
    ("Quận 12 - Trường Chinh (An Sương)", "NORTH", 10.8435, 106.6135),
    ("Hóc Môn - Lý Thường Kiệt", "NORTH", 10.8870, 106.5910),
    ("Hóc Môn - Quốc Lộ 22", "NORTH", 10.8725, 106.5820),
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 64)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def build_tphcm_dataset() -> dict[str, Any]:
    rng = random.Random(42)
    stops: list[dict[str, Any]] = []
    for idx, (name, zone, lat, lng) in enumerate(RAW_TPHCM_STOPS, start=1):
        weight_kg = round(rng.uniform(55.0, 175.0), 1)
        # Mildly correlated volume with occasional bulky/heavy variation
        volume_m3 = round(max(0.30, weight_kg * rng.uniform(0.0065, 0.0105)), 2)
        dist_from_depot_km = _haversine_km(
            DEPOT_TPHCM["lat"], DEPOT_TPHCM["lng"], lat, lng
        ) * 1.35
        # Tight but realistic urban B2B delivery deadline (minutes from departure)
        base_eta = (dist_from_depot_km / 28.0) * 60.0
        deadline_min = int(round(base_eta * 2.2 + rng.randint(25, 95)))
        stops.append(
            {
                "id": idx,
                "name": name,
                "zone": zone,
                "lat": lat,
                "lng": lng,
                "weight_kg": weight_kg,
                "volume_m3": volume_m3,
                "deadline_minutes": deadline_min,
            }
        )

    payload = {
        "name": "tphcm_poi_60",
        "seed": 42,
        "depot": DEPOT_TPHCM,
        "stops": stops,
    }
    out_path = PROCESSED_DIR / "tphcm_poi_60.json"
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] TP.HCM POI Dataset -> {out_path.name} ({len(stops)} stops)")
    return {
        "status": "READY",
        "file": str(out_path),
        "sha256": sha256_file(out_path),
        "stop_count": len(stops),
        "zones": {
            z: sum(1 for s in stops if s["zone"] == z)
            for z in ("CENTER", "EAST", "WEST", "SOUTH", "NORTH")
        },
    }


def _parse_tsplib_euc2d(text: str, expected_dim: int) -> list[tuple[int, float, float]]:
    coords: list[tuple[int, float, float]] = []
    in_section = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        upper = line.upper()
        if upper == "NODE_COORD_SECTION":
            in_section = True
            continue
        if upper in ("EOF", "DISPLAY_DATA_SECTION"):
            break
        if in_section:
            parts = line.split()
            if len(parts) >= 3:
                coords.append((int(parts[0]), float(parts[1]), float(parts[2])))
    if len(coords) != expected_dim:
        raise ValueError(f"Expected {expected_dim} nodes, parsed {len(coords)}")
    return coords


def build_tsplib_dataset(force: bool = False, skip_download: bool = False) -> dict[str, Any]:
    instances: list[dict[str, Any]] = []
    errors: list[str] = []

    for item in TSPLIB_CATALOG:
        name = item["name"]
        raw_tsp = RAW_DIR / f"{name}.tsp"
        if not raw_tsp.exists() or force:
            if skip_download and not raw_tsp.exists():
                errors.append(f"{name}: missing locally (--skip-download)")
                continue
            url = f"{TSPLIB_BASE_URL}/{name}.tsp"
            try:
                print(f"[TSPLIB] Downloading {name}.tsp ...")
                with httpx.Client(follow_redirects=True, timeout=30.0) as client:
                    resp = client.get(url)
                    resp.raise_for_status()
                raw_tsp.write_text(resp.text, encoding="utf-8")
            except Exception as exc:
                errors.append(f"{name}: download failed ({exc})")
                continue

        try:
            text = raw_tsp.read_text(encoding="utf-8", errors="replace")
            nodes = _parse_tsplib_euc2d(text, item["expected_dim"])
            n = len(nodes)
            # Standard TSPLIB EUC_2D integer distance: nint(sqrt(dx^2 + dy^2))
            matrix: list[list[int]] = [[0] * n for _ in range(n)]
            for i in range(n):
                _, x1, y1 = nodes[i]
                for j in range(i + 1, n):
                    _, x2, y2 = nodes[j]
                    d = int(math.hypot(x1 - x2, y1 - y2) + 0.5)
                    matrix[i][j] = d
                    matrix[j][i] = d
            instances.append(
                {
                    "name": name,
                    "dimension": n,
                    "bks": item["bks"],
                    "edge_weight_type": item["edge_weight_type"],
                    "source_sha256": sha256_file(raw_tsp),
                    "coords": [[x, y] for _, x, y in nodes],
                    "distance_matrix": matrix,
                }
            )
        except Exception as exc:
            errors.append(f"{name}: parse failed ({exc})")

    out_path = PROCESSED_DIR / "tsplib_instances.json"
    out_path.write_text(
        json.dumps({"instances": instances, "errors": errors}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    status = "READY" if len(instances) == len(TSPLIB_CATALOG) else ("PARTIAL" if instances else "MISSING_RAW_TSP")
    print(f"[OK] TSPLIB Dataset -> {out_path.name} ({len(instances)}/{len(TSPLIB_CATALOG)} instances, status={status})")
    if errors:
        print("  [WARN] TSPLIB errors:", "; ".join(errors))
    return {
        "status": status,
        "file": str(out_path),
        "sha256": sha256_file(out_path),
        "instance_count": len(instances),
        "expected_count": len(TSPLIB_CATALOG),
        "errors": errors,
    }


def build_edge_cases_dataset() -> dict[str, Any]:
    cases: list[dict[str, Any]] = [
        {
            "case_id": "EDGE_ZERO_STOPS",
            "category": "SOLVER_BOUNDARY",
            "description": "0 điểm dừng -> trả về FEASIBLE, quãng đường 0.0m",
            "params": {"num_stops": 0, "capacity_weight_kg": 1000.0, "capacity_volume_m3": 8.0},
            "expected": {"status": "FEASIBLE", "total_distance_m": 0.0, "stop_count": 0},
        },
        {
            "case_id": "EDGE_SINGLE_STOP",
            "category": "SOLVER_BOUNDARY",
            "description": "1 điểm dừng -> trả về OPTIMAL, tổng quãng đường khứ hồi chính xác",
            "params": {
                "depot": [10.8015, 106.6542],
                "stops": [{"name": "Stop Q1", "lat": 10.7769, "lng": 106.7009, "weight": 120.0, "volume": 1.0}],
                "capacity_weight_kg": 1000.0,
                "capacity_volume_m3": 8.0,
            },
            "expected": {"status": "OPTIMAL", "ordered_stop_indices": [1]},
        },
        {
            "case_id": "EDGE_EXACT_CAPACITY_100PCT",
            "category": "CAPACITY_CONSTRAINT",
            "description": "Tổng trọng lượng & thể tích chạm đúng 100.0% sức chứa xe",
            "params": {
                "depot": [10.8015, 106.6542],
                "stops": [
                    {"name": "S1", "lat": 10.7769, "lng": 106.7009, "weight": 400.0, "volume": 3.0},
                    {"name": "S2", "lat": 10.7812, "lng": 106.6845, "weight": 350.0, "volume": 2.5},
                    {"name": "S3", "lat": 10.8030, "lng": 106.7112, "weight": 250.0, "volume": 2.5},
                ],
                "capacity_weight_kg": 1000.0,
                "capacity_volume_m3": 8.0,
            },
            "expected": {"status_in": ["OPTIMAL", "FEASIBLE"], "checker_valid": True},
        },
        {
            "case_id": "EDGE_OVER_WEIGHT_ONLY",
            "category": "CAPACITY_CONSTRAINT",
            "description": "Vượt trọng lượng (1050kg > 1000kg) dù thể tích đạt (4.0m3 <= 8.0m3) -> INFEASIBLE",
            "params": {
                "depot": [10.8015, 106.6542],
                "stops": [
                    {"name": "Heavy 1", "lat": 10.7769, "lng": 106.7009, "weight": 600.0, "volume": 2.0},
                    {"name": "Heavy 2", "lat": 10.7812, "lng": 106.6845, "weight": 450.0, "volume": 2.0},
                ],
                "capacity_weight_kg": 1000.0,
                "capacity_volume_m3": 8.0,
            },
            "expected": {"status": "INFEASIBLE"},
        },
        {
            "case_id": "EDGE_OVER_VOLUME_ONLY",
            "category": "CAPACITY_CONSTRAINT",
            "description": "Hàng nhẹ nhưng cồng kềnh vượt thể tích (8.5m3 > 8.0m3) dù trọng lượng đạt -> INFEASIBLE",
            "params": {
                "depot": [10.8015, 106.6542],
                "stops": [
                    {"name": "Bulky 1", "lat": 10.7769, "lng": 106.7009, "weight": 150.0, "volume": 4.5},
                    {"name": "Bulky 2", "lat": 10.7812, "lng": 106.6845, "weight": 150.0, "volume": 4.0},
                ],
                "capacity_weight_kg": 1000.0,
                "capacity_volume_m3": 8.0,
            },
            "expected": {"status": "INFEASIBLE"},
        },
        {
            "case_id": "EDGE_COLOCATED_50M",
            "category": "ENGINE_CONSOLIDATION",
            "description": "2 điểm cách nhau <= 50m trong tuyến 8 điểm phải được gộp đi liền kề nhau",
            "params": {
                "depot": [10.8015, 106.6542],
                "stops": [
                    {"name": "Q1-A", "lat": 10.77690, "lng": 106.70090, "weight": 80.0, "volume": 0.6},
                    {"name": "Q3", "lat": 10.78120, "lng": 106.68450, "weight": 70.0, "volume": 0.5},
                    {"name": "Q7", "lat": 10.73800, "lng": 106.71500, "weight": 90.0, "volume": 0.7},
                    {"name": "ThuDuc", "lat": 10.85000, "lng": 106.77200, "weight": 110.0, "volume": 0.8},
                    {"name": "GoVap", "lat": 10.83500, "lng": 106.66600, "weight": 100.0, "volume": 0.7},
                    {"name": "Q1-B (~15m from Q1-A)", "lat": 10.77700, "lng": 106.70098, "weight": 60.0, "volume": 0.4},
                    {"name": "TanPhu", "lat": 10.78300, "lng": 106.62800, "weight": 85.0, "volume": 0.6},
                    {"name": "Q5", "lat": 10.75400, "lng": 106.66000, "weight": 75.0, "volume": 0.5},
                ],
                "colocated_pair": [1, 6],
                "capacity_weight_kg": 1500.0,
                "capacity_volume_m3": 12.0,
            },
            "expected": {"adjacent_pair": True},
        },
        {
            "case_id": "EDGE_VIETNAM_CORRIDOR_NS",
            "category": "VIETNAM_CORRIDOR",
            "description": "Tuyến liên miền TP.HCM -> Đà Nẵng -> Hà Nội đi qua hành lang QL1A, không cắt qua Lào/Campuchia",
            "params": {
                "coords": [
                    [10.8015, 106.6542],  # TP.HCM
                    [16.0544, 108.2022],  # Da Nang
                    [21.0285, 105.8542],  # Ha Noi
                ]
            },
            "expected": {"corridor_triggered": True, "min_polyline_points": 10},
        },
        {
            "case_id": "EDGE_OSRM_FALLBACK",
            "category": "RESILIENCE",
            "description": "Khi OSRM lỗi/unreachable, ResilientDistanceService tự fallback sang Haversine",
            "params": {
                "coords": [[10.8015, 106.6542], [10.7769, 106.7009], [10.8500, 106.7720]],
                "osrm_url": "http://127.0.0.1:59999",
            },
            "expected": {"is_fallback": True},
        },
        {
            "case_id": "EDGE_CHECKER_MISSING_STOP",
            "category": "SOLUTION_CHECKER",
            "description": "SolutionChecker phát hiện thiếu điểm dừng trong hoán vị (Negative test)",
            "params": {"num_stops": 4, "ordered_stop_indices": [1, 2, 3], "capacity_weight": 1000.0, "capacity_volume": 8.0},
            "expected": {"is_valid": False, "is_permutation_valid": False},
        },
        {
            "case_id": "EDGE_CHECKER_DUPLICATE_STOP",
            "category": "SOLUTION_CHECKER",
            "description": "SolutionChecker phát hiện lặp điểm dừng trong hoán vị (Negative test)",
            "params": {"num_stops": 4, "ordered_stop_indices": [1, 2, 2, 3], "capacity_weight": 1000.0, "capacity_volume": 8.0},
            "expected": {"is_valid": False, "is_permutation_valid": False},
        },
        {
            "case_id": "EDGE_CHECKER_OVER_WEIGHT",
            "category": "SOLUTION_CHECKER",
            "description": "SolutionChecker phát hiện tổng tải trọng vượt giới hạn xe (Negative test)",
            "params": {"num_stops": 3, "ordered_stop_indices": [1, 2, 3], "weights": [0.0, 400.0, 400.0, 300.0], "volumes": [0.0, 1.0, 1.0, 1.0], "capacity_weight": 1000.0, "capacity_volume": 8.0},
            "expected": {"is_valid": False, "is_capacity_valid": False},
        },
        {
            "case_id": "EDGE_CHECKER_OVER_VOLUME",
            "category": "SOLUTION_CHECKER",
            "description": "SolutionChecker phát hiện tổng thể tích vượt giới hạn xe (Negative test)",
            "params": {"num_stops": 3, "ordered_stop_indices": [1, 2, 3], "weights": [0.0, 100.0, 100.0, 100.0], "volumes": [0.0, 3.0, 3.0, 3.0], "capacity_weight": 1000.0, "capacity_volume": 8.0},
            "expected": {"is_valid": False, "is_capacity_valid": False},
        },
    ]
    out_path = PROCESSED_DIR / "route_edge_cases.json"
    out_path.write_text(json.dumps(cases, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] Edge Cases -> {out_path.name} ({len(cases)} ca kiểm thử)")
    return {
        "status": "READY",
        "file": str(out_path),
        "sha256": sha256_file(out_path),
        "case_count": len(cases),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare datasets for Route Optimization benchmarks (R1-R5).")
    parser.add_argument("--force", action="store_true", help="Re-download TSPLIB files even if cached.")
    parser.add_argument("--skip-download", action="store_true", help="Only parse cached TSPLIB files.")
    args = parser.parse_args()

    RAW_DIR.mkdir(parents=True, exist_ok=True)
    PROCESSED_DIR.mkdir(parents=True, exist_ok=True)

    manifest: dict[str, Any] = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "seed": 42,
        "raw_dir": str(RAW_DIR),
        "processed_dir": str(PROCESSED_DIR),
        "datasets": {},
    }
    manifest["datasets"]["tphcm_poi_60"] = build_tphcm_dataset()
    manifest["datasets"]["tsplib_instances"] = build_tsplib_dataset(
        force=args.force, skip_download=args.skip_download
    )
    manifest["datasets"]["route_edge_cases"] = build_edge_cases_dataset()

    manifest_path = PROCESSED_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] Đã ghi manifest tại: {manifest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
