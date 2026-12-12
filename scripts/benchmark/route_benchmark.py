"""
LogiX Route Optimization Benchmark Suite (Experiments R1-R5).

Directly benchmarks production modules in apps/route-optimizer-service/src/:
  - HaversineProvider, ResilientDistanceService, OSRMProvider, vietnam_corridor
  - ORToolsCVRPSolver, SolutionChecker, RouteEngine

Experiments:
  R1: TP.HCM Core Study (60 POIs, N in {5,10,15,20,30,50} x 20 trials)
      Compares FIFO, Regional + FIFO, Nearest Neighbor, and OR-Tools CVRP
      + Exact Held-Karp DP check on N in {10, 12, 14}.
  R2: TSPLIB Academic Gold Standard (6 instances with known global BKS)
      Measures Optimality Gap (%) vs FIFO, Nearest Neighbor, and OR-Tools GLS.
  R3: Metaheuristic & Time-Budget Ablation (N in {20, 35, 50})
      Compares PCA-only, Greedy Descent, Guided Local Search, Simulated Annealing
      + time_limit_ms in [200, 500, 1000, 2000, 5000].
  R4: Constraints, Edge Cases & Resilience (12 deterministic cases).
  R5: Scalability (N=5..100) & Batch Concurrency (50 routes x 1,2,4,8 workers).
"""

from __future__ import annotations

import argparse
import asyncio
import concurrent.futures
import json
import math
import os
import platform
import random
import statistics
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from ortools.constraint_solver import pywrapcp, routing_enums_pb2

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

BENCHMARK_DIR = Path(__file__).resolve().parent
BACKEND_ROOT = BENCHMARK_DIR.parents[1]
ROUTE_SRC = BACKEND_ROOT / "apps" / "route-optimizer-service" / "src"
if str(ROUTE_SRC) not in sys.path:
    sys.path.insert(0, str(ROUTE_SRC))

from logix_route_optimizer.modules.distance.haversine import (  # noqa: E402
    HaversineProvider,
)
from logix_route_optimizer.modules.distance.osrm import OSRMProvider  # noqa: E402
from logix_route_optimizer.modules.distance.service import (  # noqa: E402
    ResilientDistanceService,
)
from logix_route_optimizer.modules.distance.vietnam_corridor import (  # noqa: E402
    needs_vietnam_coastal_corridor,
)
from logix_route_optimizer.modules.routing.checker import SolutionChecker  # noqa: E402
from logix_route_optimizer.modules.routing.engine import RouteEngine  # noqa: E402
from logix_route_optimizer.modules.routing.schemas import (  # noqa: E402
    LocationIn,
    RouteOptimizationRequest,
    StopIn,
    VehicleIn,
)
from logix_route_optimizer.modules.routing.solver import (  # noqa: E402
    ORToolsCVRPSolver,
)

PROCESSED_DIR = BENCHMARK_DIR / "data" / "routing" / "processed"
DOCS_DIR = BACKEND_ROOT / "docs" / "benchmarks" / "routing"
CHARTS_DIR = DOCS_DIR / "charts"

ZONE_SEQUENCE = ("CENTER", "WEST", "NORTH", "EAST", "SOUTH")
SERVICE_TIME_PER_STOP_S = 300  # 5 minutes unloading/handover per stop


def _percentile(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    return float(np.percentile(np.array(values, dtype=float), q))


def _calc_tour_distance(matrix: list[list[float]] | list[list[int]], order: list[int]) -> float:
    if not order:
        return 0.0
    total = 0.0
    curr = 0
    for nxt in order:
        total += float(matrix[curr][nxt])
        curr = nxt
    total += float(matrix[curr][0])
    return total


def _calc_ontime_rate(
    durations_s: list[list[int]],
    order: list[int],
    deadlines_min: list[int],
) -> float:
    """Compute simulated on-time delivery percentage using cumulative ETA."""
    if not order:
        return 100.0
    cum_s = 0
    prev = 0
    ontime = 0
    for node in order:
        cum_s += int(durations_s[prev][node])
        eta_min = cum_s / 60.0
        if eta_min <= deadlines_min[node]:
            ontime += 1
        cum_s += SERVICE_TIME_PER_STOP_S
        prev = node
    return 100.0 * ontime / len(order)


def _solve_nearest_neighbor(matrix: list[list[float]] | list[list[int]], n_stops: int) -> list[int]:
    unvisited = set(range(1, n_stops + 1))
    curr = 0
    order: list[int] = []
    while unvisited:
        nxt = min(unvisited, key=lambda idx: matrix[curr][idx])
        order.append(nxt)
        unvisited.remove(nxt)
        curr = nxt
    return order


def _solve_regional_fifo(stops: list[dict[str, Any]], fifo_order: list[int]) -> list[int]:
    """Group stops manually by HCMC zone while preserving arrival FIFO within each zone."""
    by_zone: dict[str, list[int]] = {z: [] for z in ZONE_SEQUENCE}
    other: list[int] = []
    for idx in fifo_order:
        zone = str(stops[idx - 1].get("zone", "CENTER"))
        if zone in by_zone:
            by_zone[zone].append(idx)
        else:
            other.append(idx)
    ordered: list[int] = []
    for z in ZONE_SEQUENCE:
        ordered.extend(by_zone[z])
    ordered.extend(other)
    return ordered


def _solve_held_karp_exact(matrix: list[list[float]], n_stops: int) -> float:
    """Exact TSP DP (Held-Karp) over depot=0 and stops=1..n_stops (for small N <= 14)."""
    # State dp[(mask, last_stop)] = min cost from depot 0 visiting `mask` ending at `last_stop` (0-indexed stop 0..n-1)
    size = 1 << n_stops
    inf = float("inf")
    dp = [[inf] * n_stops for _ in range(size)]
    for i in range(n_stops):
        dp[1 << i][i] = float(matrix[0][i + 1])

    for mask in range(1, size):
        row = dp[mask]
        for last in range(n_stops):
            if not (mask & (1 << last)):
                continue
            curr_cost = row[last]
            if curr_cost == inf:
                continue
            for nxt in range(n_stops):
                if mask & (1 << nxt):
                    continue
                nmask = mask | (1 << nxt)
                cand = curr_cost + float(matrix[last + 1][nxt + 1])
                if cand < dp[nmask][nxt]:
                    dp[nmask][nxt] = cand

    full_mask = size - 1
    return min(dp[full_mask][i] + float(matrix[i + 1][0]) for i in range(n_stops))


def _solve_cvrp_custom(
    matrix: list[list[float]] | list[list[int]],
    weights: list[float],
    volumes: list[float],
    cap_w: float,
    cap_v: float,
    *,
    metaheuristic: str,
    time_limit_ms: int = 2000,
) -> tuple[list[int], float, float]:
    """Configurable OR-Tools CVRP runner for R2/R3 ablation & time-budget studies."""
    t0 = time.perf_counter()
    num_nodes = len(matrix)
    manager = pywrapcp.RoutingIndexManager(num_nodes, 1, 0)
    routing = pywrapcp.RoutingModel(manager)

    def dist_cb(from_i: int, to_i: int) -> int:
        return int(round(matrix[manager.IndexToNode(from_i)][manager.IndexToNode(to_i)]))

    d_idx = routing.RegisterTransitCallback(dist_cb)
    routing.SetArcCostEvaluatorOfAllVehicles(d_idx)

    def w_cb(from_i: int) -> int:
        return int(round(weights[manager.IndexToNode(from_i)]))

    w_idx = routing.RegisterUnaryTransitCallback(w_cb)
    routing.AddDimensionWithVehicleCapacity(w_idx, 0, [int(round(cap_w))], True, "W")

    def v_cb(from_i: int) -> int:
        return int(round(volumes[manager.IndexToNode(from_i)] * 1000.0))

    v_idx = routing.RegisterUnaryTransitCallback(v_cb)
    routing.AddDimensionWithVehicleCapacity(
        v_idx, 0, [int(round(cap_v * 1000.0))], True, "V"
    )

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = (
        routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    )
    meta_map = {
        "PCA_ONLY": routing_enums_pb2.LocalSearchMetaheuristic.UNSET,
        "GREEDY_DESCENT": routing_enums_pb2.LocalSearchMetaheuristic.GREEDY_DESCENT,
        "GUIDED_LOCAL_SEARCH": routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH,
        "SIMULATED_ANNEALING": routing_enums_pb2.LocalSearchMetaheuristic.SIMULATED_ANNEALING,
    }
    params.local_search_metaheuristic = meta_map[metaheuristic]
    params.time_limit.FromMilliseconds(max(50, int(time_limit_ms)))

    sol = routing.SolveWithParameters(params)
    lat_ms = (time.perf_counter() - t0) * 1000.0
    if not sol:
        return list(range(1, num_nodes)), float("inf"), lat_ms

    idx = routing.Start(0)
    order: list[int] = []
    dist = 0.0
    while not routing.IsEnd(idx):
        node = manager.IndexToNode(idx)
        if node != 0:
            order.append(node)
        prev = idx
        idx = sol.Value(routing.NextVar(idx))
        dist += float(matrix[manager.IndexToNode(prev)][manager.IndexToNode(idx)])
    return order, dist, lat_ms


def _run_r5_worker(
    task: tuple[list[tuple[float, float]], list[float], list[float], float, float],
) -> float:
    """Spawn-safe worker for R5 concurrent batch benchmark."""
    coords, weights, volumes, cap_w, cap_v = task
    provider = HaversineProvider()
    solver = ORToolsCVRPSolver(time_limit_seconds=2)
    t0 = time.perf_counter()
    dist_mat, _ = provider.compute_matrix(coords)
    res = solver.solve(
        distance_matrix_m=dist_mat,
        demand_weights_kg=weights,
        demand_volumes_m3=volumes,
        capacity_weight_kg=cap_w,
        capacity_volume_m3=cap_v,
    )
    if res.status not in ("OPTIMAL", "FEASIBLE"):
        raise RuntimeError(f"R5 worker failed: {res.status} {res.message}")
    return (time.perf_counter() - t0) * 1000.0


def run_r1() -> dict[str, Any]:
    data_path = PROCESSED_DIR / "tphcm_poi_60.json"
    if not data_path.exists():
        print("[R1] Bo qua vi thieu tphcm_poi_60.json")
        return {"status": "SKIPPED_MISSING_DATA"}

    print("\n=== Experiment R1: TP.HCM Core Study (N=5..50 x 20 trials) ===")
    raw = json.loads(data_path.read_text(encoding="utf-8"))
    depot = raw["depot"]
    pool: list[dict[str, Any]] = raw["stops"]
    provider = HaversineProvider()
    solver = ORToolsCVRPSolver(time_limit_seconds=2)

    sizes = [5, 10, 15, 20, 30, 50]
    trials_per_size = 20
    rng = random.Random(42)
    by_size: list[dict[str, Any]] = []

    for n in sizes:
        d_fifo_list: list[float] = []
        d_reg_list: list[float] = []
        d_nn_list: list[float] = []
        d_or_list: list[float] = []
        sav_fifo: list[float] = []
        sav_reg: list[float] = []
        sav_nn: list[float] = []
        win_nn: list[bool] = []
        win_fifo: list[bool] = []
        w_utils: list[float] = []
        v_utils: list[float] = []
        ot_fifo: list[float] = []
        ot_reg: list[float] = []
        ot_nn: list[float] = []
        ot_or: list[float] = []
        lats: list[float] = []
        checker_pass = 0

        for _ in range(trials_per_size):
            selected = rng.sample(pool, n)
            coords = [(depot["lat"], depot["lng"])] + [(s["lat"], s["lng"]) for s in selected]
            dist_mat, dur_mat = provider.compute_matrix(coords)

            weights = [0.0] + [float(s["weight_kg"]) for s in selected]
            volumes = [0.0] + [float(s["volume_m3"]) for s in selected]
            deadlines = [0] + [int(s["deadline_minutes"]) for s in selected]

            total_w = sum(weights[1:])
            total_v = sum(volumes[1:])
            # Tight realistic capacity: 70%-90% utilization while always feasible
            cap_w = round(total_w / rng.uniform(0.72, 0.88), 1)
            cap_v = round(total_v / rng.uniform(0.72, 0.88), 2)
            w_utils.append(100.0 * total_w / cap_w)
            v_utils.append(100.0 * total_v / cap_v)

            fifo_order = list(range(1, n + 1))
            rng.shuffle(fifo_order)
            reg_order = _solve_regional_fifo(selected, fifo_order)
            nn_order = _solve_nearest_neighbor(dist_mat, n)

            res = solver.solve(
                distance_matrix_m=dist_mat,
                demand_weights_kg=weights,
                demand_volumes_m3=volumes,
                capacity_weight_kg=cap_w,
                capacity_volume_m3=cap_v,
            )
            chk = SolutionChecker.check_solution(
                res.ordered_stop_indices, n, dist_mat, weights, volumes, cap_w, cap_v
            )
            if chk.is_valid and res.status in ("OPTIMAL", "FEASIBLE"):
                checker_pass += 1

            d_fifo = _calc_tour_distance(dist_mat, fifo_order) / 1000.0
            d_reg = _calc_tour_distance(dist_mat, reg_order) / 1000.0
            d_nn = _calc_tour_distance(dist_mat, nn_order) / 1000.0
            d_or = chk.recalculated_distance_m / 1000.0

            d_fifo_list.append(d_fifo)
            d_reg_list.append(d_reg)
            d_nn_list.append(d_nn)
            d_or_list.append(d_or)
            sav_fifo.append(100.0 * (d_fifo - d_or) / d_fifo if d_fifo > 0 else 0.0)
            sav_reg.append(100.0 * (d_reg - d_or) / d_reg if d_reg > 0 else 0.0)
            sav_nn.append(100.0 * (d_nn - d_or) / d_nn if d_nn > 0 else 0.0)
            win_nn.append(d_or <= d_nn + 1e-6)
            win_fifo.append(d_or <= d_fifo + 1e-6)

            ot_fifo.append(_calc_ontime_rate(dur_mat, fifo_order, deadlines))
            ot_reg.append(_calc_ontime_rate(dur_mat, reg_order, deadlines))
            ot_nn.append(_calc_ontime_rate(dur_mat, nn_order, deadlines))
            ot_or.append(_calc_ontime_rate(dur_mat, res.ordered_stop_indices, deadlines))
            lats.append(res.solver_latency_ms)

        row = {
            "stops": n,
            "trials": trials_per_size,
            "fifo_km": round(statistics.mean(d_fifo_list), 2),
            "regional_fifo_km": round(statistics.mean(d_reg_list), 2),
            "nearest_neighbor_km": round(statistics.mean(d_nn_list), 2),
            "ortools_km": round(statistics.mean(d_or_list), 2),
            "savings_vs_fifo_pct": round(statistics.mean(sav_fifo), 2),
            "savings_vs_regional_pct": round(statistics.mean(sav_reg), 2),
            "savings_vs_nn_pct": round(statistics.mean(sav_nn), 2),
            "win_rate_vs_nn_pct": round(100.0 * sum(win_nn) / trials_per_size, 1),
            "win_rate_vs_fifo_pct": round(100.0 * sum(win_fifo) / trials_per_size, 1),
            "weight_util_pct": round(statistics.mean(w_utils), 1),
            "volume_util_pct": round(statistics.mean(v_utils), 1),
            "ontime_fifo_pct": round(statistics.mean(ot_fifo), 1),
            "ontime_regional_pct": round(statistics.mean(ot_reg), 1),
            "ontime_nn_pct": round(statistics.mean(ot_nn), 1),
            "ontime_ortools_pct": round(statistics.mean(ot_or), 1),
            "checker_pass_rate_pct": round(100.0 * checker_pass / trials_per_size, 1),
            "latency_p50_ms": round(statistics.median(lats), 2),
            "latency_p95_ms": round(_percentile(lats, 95), 2),
        }
        by_size.append(row)
        print(
            f"  [R1][N={n:<2}] FIFO={row['fifo_km']:6.2f}km | Reg+FIFO={row['regional_fifo_km']:6.2f}km | "
            f"NN={row['nearest_neighbor_km']:6.2f}km | OR-Tools={row['ortools_km']:6.2f}km "
            f"(Save/FIFO={row['savings_vs_fifo_pct']}%, Save/Reg={row['savings_vs_regional_pct']}%, "
            f"Save/NN={row['savings_vs_nn_pct']}%, Win/NN={row['win_rate_vs_nn_pct']}%)"
        )

    # Exact Held-Karp DP cross-check on small TP.HCM subsets (N=10, 12, 14)
    held_karp_rows: list[dict[str, Any]] = []
    for n in (10, 12, 14):
        gaps: list[float] = []
        exact_ms_list: list[float] = []
        or_ms_list: list[float] = []
        for _ in range(5):
            selected = rng.sample(pool, n)
            coords = [(depot["lat"], depot["lng"])] + [(s["lat"], s["lng"]) for s in selected]
            dist_mat, _ = provider.compute_matrix(coords)
            # Round to integer meters cleanly for exact comparison with solver's int64 callback
            int_mat = [[float(int(round(v))) for v in row] for row in dist_mat]
            t0 = time.perf_counter()
            d_exact = _solve_held_karp_exact(int_mat, n)
            exact_ms_list.append((time.perf_counter() - t0) * 1000.0)

            res = solver.solve(
                distance_matrix_m=int_mat,
                demand_weights_kg=[0.0] + [10.0] * n,
                demand_volumes_m3=[0.0] + [0.1] * n,
                capacity_weight_kg=10000.0,
                capacity_volume_m3=100.0,
            )
            gaps.append(100.0 * (res.total_distance_m - d_exact) / d_exact)
            or_ms_list.append(res.solver_latency_ms)

        hk_row = {
            "stops": n,
            "trials": 5,
            "mean_gap_vs_exact_pct": round(statistics.mean(gaps), 3),
            "max_gap_vs_exact_pct": round(max(gaps), 3),
            "held_karp_ms_mean": round(statistics.mean(exact_ms_list), 2),
            "ortools_ms_mean": round(statistics.mean(or_ms_list), 2),
        }
        held_karp_rows.append(hk_row)
        print(
            f"  [R1][Held-Karp N={n}] OR-Tools Gap={hk_row['mean_gap_vs_exact_pct']}% "
            f"(Held-Karp={hk_row['held_karp_ms_mean']}ms vs OR-Tools={hk_row['ortools_ms_mean']}ms)"
        )

    return {"status": "COMPLETED", "by_size": by_size, "held_karp_check": held_karp_rows}


def run_r2() -> dict[str, Any]:
    data_path = PROCESSED_DIR / "tsplib_instances.json"
    if not data_path.exists():
        print("[R2] Bo qua vi thieu tsplib_instances.json")
        return {"status": "SKIPPED_MISSING_DATA"}

    payload = json.loads(data_path.read_text(encoding="utf-8"))
    instances: list[dict[str, Any]] = payload.get("instances", [])
    if not instances:
        print("[R2] Bo qua vi khong co TSPLIB instance nao trong file")
        return {"status": "SKIPPED_EMPTY_TSPLIB"}

    print(f"\n=== Experiment R2: TSPLIB Academic Gold Standard ({len(instances)} instances) ===")
    rows: list[dict[str, Any]] = []
    solver_2s = ORToolsCVRPSolver(time_limit_seconds=2)

    for inst in instances:
        name = inst["name"]
        dim = int(inst["dimension"])
        bks = float(inst["bks"])
        mat = inst["distance_matrix"]
        n_stops = dim - 1
        weights = [0.0] + [1.0] * n_stops
        volumes = [0.0] + [0.01] * n_stops
        cap_w = float(n_stops + 100)
        cap_v = float(n_stops + 100)

        fifo_order = list(range(1, n_stops + 1))
        d_fifo = _calc_tour_distance(mat, fifo_order)
        nn_order = _solve_nearest_neighbor(mat, n_stops)
        d_nn = _calc_tour_distance(mat, nn_order)

        res_2s = solver_2s.solve(
            distance_matrix_m=mat,
            demand_weights_kg=weights,
            demand_volumes_m3=volumes,
            capacity_weight_kg=cap_w,
            capacity_volume_m3=cap_v,
        )
        chk = SolutionChecker.check_solution(
            res_2s.ordered_stop_indices, n_stops, mat, weights, volumes, cap_w, cap_v
        )
        assert chk.is_valid, f"TSPLIB checker failed on {name}: {chk.violations}"
        d_or_2s = chk.recalculated_distance_m

        _, d_or_5s, lat_5s = _solve_cvrp_custom(
            mat, weights, volumes, cap_w, cap_v,
            metaheuristic="GUIDED_LOCAL_SEARCH",
            time_limit_ms=5000,
        )

        row = {
            "name": name,
            "nodes": dim,
            "bks": int(bks),
            "fifo_dist": int(round(d_fifo)),
            "fifo_gap_pct": round(100.0 * (d_fifo - bks) / bks, 2),
            "nn_dist": int(round(d_nn)),
            "nn_gap_pct": round(100.0 * (d_nn - bks) / bks, 2),
            "ortools_2s_dist": int(round(d_or_2s)),
            "ortools_2s_gap_pct": round(100.0 * (d_or_2s - bks) / bks, 2),
            "ortools_2s_ms": round(res_2s.solver_latency_ms, 1),
            "ortools_5s_dist": int(round(d_or_5s)),
            "ortools_5s_gap_pct": round(100.0 * (d_or_5s - bks) / bks, 2),
            "ortools_5s_ms": round(lat_5s, 1),
        }
        rows.append(row)
        print(
            f"  [R2][{name:<8} N={dim:<3}] BKS={int(bks):<6} | "
            f"FIFO Gap={row['fifo_gap_pct']:6.2f}% | NN Gap={row['nn_gap_pct']:5.2f}% | "
            f"OR-Tools(2s) Gap={row['ortools_2s_gap_pct']:5.2f}% ({row['ortools_2s_ms']:.0f}ms)"
        )

    return {
        "status": "COMPLETED",
        "instances": rows,
        "mean_gap_fifo_pct": round(statistics.mean(r["fifo_gap_pct"] for r in rows), 2),
        "mean_gap_nn_pct": round(statistics.mean(r["nn_gap_pct"] for r in rows), 2),
        "mean_gap_ortools_2s_pct": round(statistics.mean(r["ortools_2s_gap_pct"] for r in rows), 2),
        "mean_gap_ortools_5s_pct": round(statistics.mean(r["ortools_5s_gap_pct"] for r in rows), 2),
    }


def run_r3() -> dict[str, Any]:
    data_path = PROCESSED_DIR / "tphcm_poi_60.json"
    if not data_path.exists():
        print("[R3] Bo qua vi thieu tphcm_poi_60.json")
        return {"status": "SKIPPED_MISSING_DATA"}

    print("\n=== Experiment R3: Metaheuristic & Time-Budget Ablation ===")
    raw = json.loads(data_path.read_text(encoding="utf-8"))
    depot = raw["depot"]
    pool: list[dict[str, Any]] = raw["stops"]
    provider = HaversineProvider()
    rng = random.Random(100)

    # Pre-sample fixed instances per size for paired comparison
    ablation_sizes = [20, 35, 50]
    trials = 10
    samples: dict[int, list[tuple[list[list[float]], list[float], list[float], float, float]]] = {}
    for n in ablation_sizes:
        samples[n] = []
        for _ in range(trials):
            selected = rng.sample(pool, n)
            coords = [(depot["lat"], depot["lng"])] + [(s["lat"], s["lng"]) for s in selected]
            dist_mat, _ = provider.compute_matrix(coords)
            weights = [0.0] + [float(s["weight_kg"]) for s in selected]
            volumes = [0.0] + [float(s["volume_m3"]) for s in selected]
            samples[n].append((dist_mat, weights, volumes, sum(weights) * 1.25, sum(volumes) * 1.25))

    meta_strategies = ["PCA_ONLY", "GREEDY_DESCENT", "GUIDED_LOCAL_SEARCH", "SIMULATED_ANNEALING"]
    meta_rows: list[dict[str, Any]] = []
    for n in ablation_sizes:
        for meta in meta_strategies:
            dists: list[float] = []
            lats: list[float] = []
            for dist_mat, weights, volumes, cap_w, cap_v in samples[n]:
                _, dist_m, lat_ms = _solve_cvrp_custom(
                    dist_mat, weights, volumes, cap_w, cap_v,
                    metaheuristic=meta,
                    time_limit_ms=2000,
                )
                dists.append(dist_m / 1000.0)
                lats.append(lat_ms)
            row = {
                "stops": n,
                "metaheuristic": meta,
                "is_production_default": meta == "GUIDED_LOCAL_SEARCH",
                "mean_km": round(statistics.mean(dists), 2),
                "mean_ms": round(statistics.mean(lats), 2),
                "p95_ms": round(_percentile(lats, 95), 2),
            }
            meta_rows.append(row)
            print(f"  [R3][N={n}][{meta:<19}] mean_km={row['mean_km']:6.2f} km, mean_ms={row['mean_ms']:7.1f} ms")

    # Part B: GLS time-budget trade-off on N=35 and N=50
    budgets_ms = [200, 500, 1000, 2000, 5000]
    budget_rows: list[dict[str, Any]] = []
    for n in (35, 50):
        for budget in budgets_ms:
            dists = []
            lats = []
            for dist_mat, weights, volumes, cap_w, cap_v in samples[n]:
                _, dist_m, lat_ms = _solve_cvrp_custom(
                    dist_mat, weights, volumes, cap_w, cap_v,
                    metaheuristic="GUIDED_LOCAL_SEARCH",
                    time_limit_ms=budget,
                )
                dists.append(dist_m / 1000.0)
                lats.append(lat_ms)
            row = {
                "stops": n,
                "time_limit_ms": budget,
                "mean_km": round(statistics.mean(dists), 2),
                "mean_ms": round(statistics.mean(lats), 1),
            }
            budget_rows.append(row)
            print(f"  [R3][GLS N={n}][budget={budget:4d}ms] mean_km={row['mean_km']:6.2f} km (actual {row['mean_ms']}ms)")

    return {
        "status": "COMPLETED",
        "metaheuristic_comparison": meta_rows,
        "time_budget_tradeoff": budget_rows,
    }


def run_r4() -> dict[str, Any]:
    data_path = PROCESSED_DIR / "route_edge_cases.json"
    if not data_path.exists():
        print("[R4] Bo qua vi thieu route_edge_cases.json")
        return {"status": "SKIPPED_MISSING_DATA"}

    print("\n=== Experiment R4: Constraints, Edge Cases & Resilience (12 cases) ===")
    cases = json.loads(data_path.read_text(encoding="utf-8"))
    provider = HaversineProvider()
    solver = ORToolsCVRPSolver(time_limit_seconds=2)
    results: list[dict[str, Any]] = []
    passed = 0

    for case in cases:
        cid = case["case_id"]
        cat = case["category"]
        p = case["params"]
        exp = case["expected"]
        ok = False
        detail = ""
        t0 = time.perf_counter()

        try:
            if cid == "EDGE_ZERO_STOPS":
                res = solver.solve([[0.0]], [0.0], [0.0], p["capacity_weight_kg"], p["capacity_volume_m3"])
                ok = res.status == exp["status"] and res.total_distance_m == 0.0 and len(res.ordered_stop_indices) == 0
                detail = f"status={res.status}, dist={res.total_distance_m}"

            elif cid == "EDGE_SINGLE_STOP":
                coords = [tuple(p["depot"])] + [(s["lat"], s["lng"]) for s in p["stops"]]
                mat, _ = provider.compute_matrix(coords)
                res = solver.solve(
                    mat,
                    [0.0, p["stops"][0]["weight"]],
                    [0.0, p["stops"][0]["volume"]],
                    p["capacity_weight_kg"],
                    p["capacity_volume_m3"],
                )
                expected_d = mat[0][1] + mat[1][0]
                ok = (
                    res.status == "OPTIMAL"
                    and res.ordered_stop_indices == [1]
                    and abs(res.total_distance_m - expected_d) < 1e-3
                )
                detail = f"status={res.status}, dist={res.total_distance_m:.1f}m"

            elif cid in ("EDGE_EXACT_CAPACITY_100PCT", "EDGE_OVER_WEIGHT_ONLY", "EDGE_OVER_VOLUME_ONLY"):
                coords = [tuple(p["depot"])] + [(s["lat"], s["lng"]) for s in p["stops"]]
                mat, _ = provider.compute_matrix(coords)
                weights = [0.0] + [s["weight"] for s in p["stops"]]
                volumes = [0.0] + [s["volume"] for s in p["stops"]]
                res = solver.solve(mat, weights, volumes, p["capacity_weight_kg"], p["capacity_volume_m3"])
                if "status" in exp:
                    ok = res.status == exp["status"]
                else:
                    chk = SolutionChecker.check_solution(
                        res.ordered_stop_indices, len(p["stops"]), mat, weights, volumes,
                        p["capacity_weight_kg"], p["capacity_volume_m3"],
                    )
                    ok = res.status in exp["status_in"] and chk.is_valid == exp["checker_valid"]
                detail = f"status={res.status}"

            elif cid == "EDGE_COLOCATED_50M":
                req = RouteOptimizationRequest(
                    depot=LocationIn(lat=p["depot"][0], lng=p["depot"][1]),
                    vehicle=VehicleIn(
                        capacity_weight_kg=p["capacity_weight_kg"],
                        capacity_volume_m3=p["capacity_volume_m3"],
                    ),
                    stops=[
                        StopIn(
                            stop_name=s["name"],
                            lat=s["lat"],
                            lng=s["lng"],
                            demand_weight_kg=s["weight"],
                            demand_volume_m3=s["volume"],
                        )
                        for s in p["stops"]
                    ],
                )
                engine = RouteEngine(
                    distance_service=ResilientDistanceService(
                        osrm_provider=OSRMProvider(base_url="http://127.0.0.1:59999", timeout_seconds=0.2)
                    ),
                    solver=solver,
                )
                out = asyncio.run(engine.compute_route(req))
                names = [s.stop_name for s in out.stops]
                i1 = names.index("Q1-A")
                i2 = names.index("Q1-B (~15m from Q1-A)")
                ok = abs(i1 - i2) == 1
                detail = f"positions=({i1+1}, {i2+1}) adjacent={ok}"

            elif cid == "EDGE_VIETNAM_CORRIDOR_NS":
                coords = [tuple(c) for c in p["coords"]]
                corridor_active = needs_vietnam_coastal_corridor(
                    coords[0][0], coords[0][1], coords[1][0], coords[1][1]
                )
                svc = ResilientDistanceService(
                    osrm_provider=OSRMProvider(base_url="http://127.0.0.1:59999", timeout_seconds=0.2)
                )
                geom = asyncio.run(svc.get_route_geometry(coords))
                ok = corridor_active and len(geom.geometry_coords) >= exp["min_polyline_points"]
                detail = f"corridor_active={corridor_active}, pts={len(geom.geometry_coords)}, dist_km={geom.total_distance_m/1000:.1f}"

            elif cid == "EDGE_OSRM_FALLBACK":
                coords = [tuple(c) for c in p["coords"]]
                svc = ResilientDistanceService(
                    osrm_provider=OSRMProvider(base_url=p["osrm_url"], timeout_seconds=0.2)
                )
                mat_res = asyncio.run(svc.get_distance_and_duration_matrix(coords))
                ok = mat_res.is_fallback == exp["is_fallback"] and len(mat_res.distances_m) == len(coords)
                detail = f"provider={mat_res.provider_name}, is_fallback={mat_res.is_fallback}"

            elif cat == "SOLUTION_CHECKER":
                n = p["num_stops"]
                dummy_mat = [[1000.0 if i != j else 0.0 for j in range(n + 1)] for i in range(n + 1)]
                weights = p.get("weights", [0.0] + [100.0] * n)
                volumes = p.get("volumes", [0.0] + [1.0] * n)
                chk = SolutionChecker.check_solution(
                    p["ordered_stop_indices"], n, dummy_mat, weights, volumes,
                    p["capacity_weight"], p["capacity_volume"],
                )
                ok = chk.is_valid == exp["is_valid"]
                if "is_permutation_valid" in exp:
                    ok = ok and (chk.is_permutation_valid == exp["is_permutation_valid"])
                if "is_capacity_valid" in exp:
                    ok = ok and (chk.is_capacity_valid == exp["is_capacity_valid"])
                detail = "; ".join(chk.violations) or "valid"
        except Exception as exc:
            ok = False
            detail = f"ERROR: {exc}"

        lat_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        if ok:
            passed += 1
        results.append(
            {
                "case_id": cid,
                "category": cat,
                "description": case["description"],
                "passed": ok,
                "latency_ms": lat_ms,
                "detail": detail,
            }
        )
        print(f"  [R4][{'PASS' if ok else 'FAIL'}] {cid:<28} ({lat_ms:.1f}ms) -> {detail}")

    return {
        "status": "COMPLETED",
        "total": len(cases),
        "passed": passed,
        "failed": len(cases) - passed,
        "cases": results,
    }


def run_r5(workers_list: list[int]) -> dict[str, Any]:
    data_path = PROCESSED_DIR / "tphcm_poi_60.json"
    if not data_path.exists():
        print("[R5] Bo qua vi thieu tphcm_poi_60.json")
        return {"status": "SKIPPED_MISSING_DATA"}

    print(f"\n=== Experiment R5: Scalability (N=5..100) & Concurrency (workers={workers_list}) ===")
    raw = json.loads(data_path.read_text(encoding="utf-8"))
    depot = raw["depot"]
    base_pool: list[dict[str, Any]] = raw["stops"]
    rng = random.Random(777)

    # Extend pool deterministically up to 100 Urban POIs if N > 60
    extended_pool = list(base_pool)
    while len(extended_pool) < 100:
        src = rng.choice(base_pool)
        extended_pool.append(
            {
                **src,
                "lat": round(src["lat"] + rng.uniform(-0.015, 0.015), 5),
                "lng": round(src["lng"] + rng.uniform(-0.015, 0.015), 5),
            }
        )

    provider = HaversineProvider()
    solver = ORToolsCVRPSolver(time_limit_seconds=2)

    # Part A: Single-route size scaling N = 5..100
    scaling_rows: list[dict[str, Any]] = []
    for n in (5, 10, 20, 30, 50, 75, 100):
        solve_lats: list[float] = []
        mat_lats: list[float] = []
        for _ in range(10):
            picked = rng.sample(extended_pool, n)
            coords = [(depot["lat"], depot["lng"])] + [(s["lat"], s["lng"]) for s in picked]
            tm = time.perf_counter()
            mat, _ = provider.compute_matrix(coords)
            mat_lats.append((time.perf_counter() - tm) * 1000.0)
            weights = [0.0] + [float(s["weight_kg"]) for s in picked]
            volumes = [0.0] + [float(s["volume_m3"]) for s in picked]
            res = solver.solve(
                mat, weights, volumes,
                capacity_weight_kg=sum(weights) * 1.25,
                capacity_volume_m3=sum(volumes) * 1.25,
            )
            solve_lats.append(res.solver_latency_ms)

        row = {
            "stops": n,
            "matrix_ms_mean": round(statistics.mean(mat_lats), 2),
            "solver_p50_ms": round(statistics.median(solve_lats), 2),
            "solver_p95_ms": round(_percentile(solve_lats, 95), 2),
            "solver_max_ms": round(max(solve_lats), 2),
            "under_5s_sla": max(solve_lats) <= 5000.0,
        }
        scaling_rows.append(row)
        print(
            f"  [R5][N={n:<3}] matrix={row['matrix_ms_mean']:5.2f}ms | "
            f"solver P50={row['solver_p50_ms']:7.1f}ms, P95={row['solver_p95_ms']:7.1f}ms, Max={row['solver_max_ms']:7.1f}ms"
        )

    # Part B: Concurrency batch 50 routes of N=20 stops
    batch_size = 50
    tasks: list[tuple[list[tuple[float, float]], list[float], list[float], float, float]] = []
    for _ in range(batch_size):
        picked = rng.sample(base_pool, 20)
        coords = [(depot["lat"], depot["lng"])] + [(s["lat"], s["lng"]) for s in picked]
        weights = [0.0] + [float(s["weight_kg"]) for s in picked]
        volumes = [0.0] + [float(s["volume_m3"]) for s in picked]
        tasks.append((coords, weights, volumes, sum(weights) * 1.25, sum(volumes) * 1.25))

    concurrency_rows: list[dict[str, Any]] = []
    base_wall: float | None = None
    for w in workers_list:
        t0 = time.perf_counter()
        if w <= 1:
            per_route_ms = [_run_r5_worker(t) for t in tasks]
        else:
            with concurrent.futures.ProcessPoolExecutor(max_workers=w) as ex:
                per_route_ms = list(ex.map(_run_r5_worker, tasks))
        wall_s = time.perf_counter() - t0
        if base_wall is None:
            base_wall = wall_s
        entry = {
            "workers": w,
            "routes": batch_size,
            "wall_time_s": round(wall_s, 3),
            "throughput_routes_per_s": round(batch_size / wall_s, 2) if wall_s > 0 else 0.0,
            "speedup": round(base_wall / wall_s, 2) if wall_s > 0 else 0.0,
            "p50_ms": round(statistics.median(per_route_ms), 2),
            "p95_ms": round(_percentile(per_route_ms, 95), 2),
        }
        concurrency_rows.append(entry)
        print(
            f"  [R5][Batch 50 x N=20][workers={w}] wall={entry['wall_time_s']}s, "
            f"throughput={entry['throughput_routes_per_s']} routes/s, speedup={entry['speedup']}x"
        )

    return {"status": "COMPLETED", "size_scaling": scaling_rows, "concurrency_batch": concurrency_rows}


def generate_charts(results: dict[str, Any]) -> list[str]:
    CHARTS_DIR.mkdir(parents=True, exist_ok=True)
    generated: list[str] = []

    r1 = results.get("r1", {})
    if r1.get("status") == "COMPLETED":
        rows = r1["by_size"]
        sizes = [r["stops"] for r in rows]
        x = np.arange(len(sizes))
        w = 0.20

        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13, 5), dpi=300)
        b1 = ax1.bar(x - 1.5 * w, [r["fifo_km"] for r in rows], w, label="FIFO (Input Order)", color="#94a3b8")
        b2 = ax1.bar(x - 0.5 * w, [r["regional_fifo_km"] for r in rows], w, label="Regional + FIFO", color="#f59e0b")
        b3 = ax1.bar(x + 0.5 * w, [r["nearest_neighbor_km"] for r in rows], w, label="Nearest Neighbor", color="#0ea5e9")
        b4 = ax1.bar(x + 1.5 * w, [r["ortools_km"] for r in rows], w, label="LogiX OR-Tools CVRP", color="#10b981")
        for bars in (b1, b4):
            ax1.bar_label(bars, fmt="%.0f", fontsize=7, padding=2)
        ax1.set_xticks(x)
        ax1.set_xticklabels([f"{s} stops" for s in sizes], fontsize=8)
        ax1.set_ylabel("Quãng đường trung bình (km)")
        ax1.set_title("Tổng quãng đường theo quy mô điểm dừng", fontsize=10, fontweight="bold")
        ax1.grid(axis="y", linestyle="--", alpha=0.35)
        ax1.legend(fontsize=8)

        ax2.plot(sizes, [r["savings_vs_fifo_pct"] for r in rows], marker="o", linewidth=2, color="#ef4444", label="Tiết kiệm vs FIFO (%)")
        ax2.plot(sizes, [r["savings_vs_regional_pct"] for r in rows], marker="^", linewidth=2, color="#f59e0b", label="Tiết kiệm vs Regional+FIFO (%)")
        ax2.plot(sizes, [r["savings_vs_nn_pct"] for r in rows], marker="s", linewidth=2, color="#2563eb", label="Tiết kiệm vs Nearest Neighbor (%)")
        for s, sf, sr, sn in zip(
            sizes,
            [r["savings_vs_fifo_pct"] for r in rows],
            [r["savings_vs_regional_pct"] for r in rows],
            [r["savings_vs_nn_pct"] for r in rows],
        ):
            ax2.annotate(f"{sf:.1f}%", (s, sf), textcoords="offset points", xytext=(0, 6), ha="center", fontsize=7)
            ax2.annotate(f"{sn:.1f}%", (s, sn), textcoords="offset points", xytext=(0, 6), ha="center", fontsize=7)
        ax2.set_xticks(sizes)
        ax2.set_xlabel("Số điểm dừng (N)")
        ax2.set_ylabel("Tỷ lệ tiết kiệm quãng đường (%)")
        ax2.set_title("Mức cải thiện (%) của OR-Tools so với Baselines", fontsize=10, fontweight="bold")
        ax2.grid(True, linestyle="--", alpha=0.35)
        ax2.legend(fontsize=8)

        fig.suptitle("R1: Thực nghiệm Tối ưu Tuyến đường TP.HCM (60 POIs, 20 trials/size)", fontsize=12, fontweight="bold")
        fig.tight_layout()
        out = CHARTS_DIR / "r1_tphcm_distance_savings.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    r2 = results.get("r2", {})
    if r2.get("status") == "COMPLETED":
        insts = r2["instances"]
        names = [f"{r['name']}\n(N={r['nodes']})" for r in insts]
        x = np.arange(len(insts))
        w = 0.27
        fig, ax = plt.subplots(figsize=(11.5, 5), dpi=300)
        b1 = ax.bar(x - w, [r["fifo_gap_pct"] for r in insts], w, label="FIFO Gap vs BKS", color="#94a3b8")
        b2 = ax.bar(x, [r["nn_gap_pct"] for r in insts], w, label="Nearest Neighbor Gap vs BKS", color="#f59e0b")
        b3 = ax.bar(x + w, [r["ortools_2s_gap_pct"] for r in insts], w, label="LogiX OR-Tools (GLS, 2s) Gap vs BKS", color="#10b981")
        ax.bar_label(b1, fmt="%.1f%%", fontsize=7, padding=2)
        ax.bar_label(b2, fmt="%.1f%%", fontsize=7, padding=2)
        ax.bar_label(b3, fmt="%.2f%%", fontsize=7, padding=2)
        ax.set_xticks(x)
        ax.set_xticklabels(names, fontsize=8)
        ax.set_ylabel("Optimality Gap so với BKS (%) — thấp hơn là tốt hơn")
        ax.set_title("R2: Kiểm chuẩn Học thuật trên Bộ TSPLIB Quốc tế (Optimal Gap %)", fontsize=11, fontweight="bold")
        ax.grid(axis="y", linestyle="--", alpha=0.35)
        ax.legend(fontsize=8)
        fig.tight_layout()
        out = CHARTS_DIR / "r2_tsplib_optimality_gap.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    r3 = results.get("r3", {})
    if r3.get("status") == "COMPLETED":
        m_rows = r3["metaheuristic_comparison"]
        b_rows = r3["time_budget_tradeoff"]
        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12.5, 4.8), dpi=300)

        metas = ["PCA_ONLY", "GREEDY_DESCENT", "GUIDED_LOCAL_SEARCH", "SIMULATED_ANNEALING"]
        short = ["PCA Only", "Greedy\nDescent", "Guided LS\n(Prod)", "Simulated\nAnnealing"]
        sizes = [20, 35, 50]
        x = np.arange(len(metas))
        w = 0.25
        for idx, (n, col) in enumerate(zip(sizes, ("#60a5fa", "#2563eb", "#1e3a8a"))):
            vals = [next(r["mean_km"] for r in m_rows if r["stops"] == n and r["metaheuristic"] == m) for m in metas]
            bars = ax1.bar(x + (idx - 1) * w, vals, w, label=f"N={n}", color=col)
            ax1.bar_label(bars, fmt="%.1f", fontsize=7, padding=2)
        ax1.set_xticks(x)
        ax1.set_xticklabels(short, fontsize=8)
        ax1.set_ylabel("Quãng đường TB (km)")
        ax1.set_title("So sánh Metaheuristic (time_limit=2s)", fontsize=10, fontweight="bold")
        ax1.grid(axis="y", linestyle="--", alpha=0.35)
        ax1.legend(fontsize=8)

        for n, col, marker in ((35, "#10b981", "o"), (50, "#ef4444", "s")):
            sub = [r for r in b_rows if r["stops"] == n]
            xs = [r["time_limit_ms"] for r in sub]
            ys = [r["mean_km"] for r in sub]
            ax2.plot(xs, ys, marker=marker, linewidth=2, color=col, label=f"GLS N={n}")
            for xv, yv in zip(xs, ys):
                ax2.annotate(f"{yv:.1f}", (xv, yv), textcoords="offset points", xytext=(0, 7), ha="center", fontsize=7)
        ax2.set_xlabel("Time Budget Limit (ms)")
        ax2.set_ylabel("Quãng đường TB (km)")
        ax2.set_title("Đường cong đánh đổi Chất lượng vs Time Budget (GLS)", fontsize=10, fontweight="bold")
        ax2.grid(True, linestyle="--", alpha=0.35)
        ax2.legend(fontsize=8)

        fig.suptitle("R3: Ablation Metaheuristic & Time-Budget Trade-off", fontsize=12, fontweight="bold")
        fig.tight_layout()
        out = CHARTS_DIR / "r3_metaheuristic_tradeoff.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    r5 = results.get("r5", {})
    if r5.get("status") == "COMPLETED":
        s_rows = r5["size_scaling"]
        c_rows = r5["concurrency_batch"]
        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 4.8), dpi=300)

        ns = [r["stops"] for r in s_rows]
        ax1.plot(ns, [r["solver_p50_ms"] for r in s_rows], marker="o", linewidth=2, color="#2563eb", label="Solver P50 (ms)")
        ax1.plot(ns, [r["solver_p95_ms"] for r in s_rows], marker="s", linewidth=2, color="#f59e0b", label="Solver P95 (ms)")
        ax1.axhline(2000.0, linestyle="--", color="#ef4444", label="Prod time_limit (2000 ms)")
        ax1.set_xlabel("Số điểm dừng (N)")
        ax1.set_ylabel("Độ trễ (ms)")
        ax1.set_title("Scaling Latency theo số điểm dừng (N=5..100)", fontsize=10, fontweight="bold")
        ax1.grid(True, linestyle="--", alpha=0.35)
        ax1.legend(fontsize=8)

        ws = [r["workers"] for r in c_rows]
        walls = [r["wall_time_s"] for r in c_rows]
        sp = [r["speedup"] for r in c_rows]
        ax2_twin = ax2.twinx()
        b = ax2.bar(ws, walls, width=0.55, color="#3b82f6", alpha=0.8, label="Wall-clock (s)")
        ax2.bar_label(b, fmt="%.2fs", fontsize=8, padding=2)
        ax2_twin.plot(ws, sp, marker="D", color="#10b981", linewidth=2, label="Speedup (x)")
        ax2.set_xticks(ws)
        ax2.set_xlabel("Workers")
        ax2.set_ylabel("Wall-clock time (s)")
        ax2_twin.set_ylabel("Speedup (x)")
        ax2.set_title("Batch 50 Routes (N=20) — Concurrency Scaling", fontsize=10, fontweight="bold")
        ax2.grid(axis="y", linestyle="--", alpha=0.35)

        fig.suptitle("R5: Scalability & Concurrency Performance", fontsize=12, fontweight="bold")
        fig.tight_layout()
        out = CHARTS_DIR / "r5_scalability_concurrency.png"
        fig.savefig(out, dpi=300)
        plt.close(fig)
        generated.append(out.name)

    return generated


def render_markdown_report(
    env_info: dict[str, Any], results: dict[str, Any], charts: list[str]
) -> str:
    lines: list[str] = [
        "# Báo cáo Benchmark: Route Optimization Engine (LogiX)",
        "",
        f"- **Thời điểm chạy (UTC):** `{env_info['timestamp_utc']}`",
        f"- **OS / CPU:** `{env_info['os']}` | `{env_info['cpu_count']} logical cores`",
        f"- **Python / OR-Tools:** `{env_info['python_version']}` | `ortools {env_info['ortools_version']}`",
        "",
    ]

    r1 = results.get("r1", {})
    lines.append("## 1. Experiment R1 — Thực nghiệm lõi TP.HCM (60 POIs, 20 trials/size)")
    lines.append("")
    if r1.get("status") != "COMPLETED":
        lines.append(f"- Trạng thái: `{r1.get('status', 'NOT_SELECTED')}`")
    else:
        lines.extend(
            [
                "| Stops | FIFO (km) | Regional+FIFO (km) | Nearest N. (km) | OR-Tools (km) | Tiết kiệm/FIFO | Tiết kiệm/Reg | Tiết kiệm/NN | Win/NN | Weight/Vol Util | On-Time (FIFO → OR) | P50/P95 (ms) |",
                "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for row in r1["by_size"]:
            lines.append(
                f"| {row['stops']} | {row['fifo_km']} | {row['regional_fifo_km']} | {row['nearest_neighbor_km']} | "
                f"**{row['ortools_km']}** | {row['savings_vs_fifo_pct']}% | {row['savings_vs_regional_pct']}% | "
                f"{row['savings_vs_nn_pct']}% | {row['win_rate_vs_nn_pct']}% | "
                f"{row['weight_util_pct']}% / {row['volume_util_pct']}% | "
                f"{row['ontime_fifo_pct']}% → **{row['ontime_ortools_pct']}%** | "
                f"{row['latency_p50_ms']} / {row['latency_p95_ms']} |"
            )
        lines.append("")
        if r1.get("held_karp_check"):
            lines.extend(
                [
                    "### Kiểm chứng với Nghiệm Tối ưu Chính xác Held-Karp (N = 10, 12, 14)",
                    "",
                    "| Stops | Trials | Mean Gap vs Exact (%) | Max Gap vs Exact (%) | Held-Karp (ms) | OR-Tools (ms) |",
                    "|---:|---:|---:|---:|---:|---:|",
                ]
            )
            for hk in r1["held_karp_check"]:
                lines.append(
                    f"| {hk['stops']} | {hk['trials']} | {hk['mean_gap_vs_exact_pct']}% | "
                    f"{hk['max_gap_vs_exact_pct']}% | {hk['held_karp_ms_mean']} | {hk['ortools_ms_mean']} |"
                )
            lines.append("")
        if "r1_tphcm_distance_savings.png" in charts:
            lines.append("![R1 TP.HCM Distance Savings](charts/r1_tphcm_distance_savings.png)")
            lines.append("")

    r2 = results.get("r2", {})
    lines.append("## 2. Experiment R2 — Kiểm chuẩn Học thuật TSPLIB (BKS & Optimality Gap)")
    lines.append("")
    if r2.get("status") != "COMPLETED":
        lines.append(f"- Trạng thái: `{r2.get('status', 'NOT_SELECTED')}`")
    else:
        lines.extend(
            [
                f"- **Mean Optimality Gap vs BKS:** FIFO = `{r2['mean_gap_fifo_pct']}%` | Nearest Neighbor = `{r2['mean_gap_nn_pct']}%` | **OR-Tools GLS (2s) = `{r2['mean_gap_ortools_2s_pct']}%`** | OR-Tools GLS (5s) = `{r2['mean_gap_ortools_5s_pct']}%`",
                "",
                "| Instance | Nodes | BKS | FIFO (Gap %) | Nearest N. (Gap %) | OR-Tools 2s (Gap %) | Latency 2s (ms) | OR-Tools 5s (Gap %) |",
                "|---|---:|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for inst in r2["instances"]:
            lines.append(
                f"| `{inst['name']}` | {inst['nodes']} | {inst['bks']} | "
                f"{inst['fifo_dist']} ({inst['fifo_gap_pct']}%) | "
                f"{inst['nn_dist']} ({inst['nn_gap_pct']}%) | "
                f"**{inst['ortools_2s_dist']} ({inst['ortools_2s_gap_pct']}%)** | {inst['ortools_2s_ms']} | "
                f"{inst['ortools_5s_dist']} ({inst['ortools_5s_gap_pct']}%) |"
            )
        lines.append("")
        if "r2_tsplib_optimality_gap.png" in charts:
            lines.append("![R2 TSPLIB Optimality Gap](charts/r2_tsplib_optimality_gap.png)")
            lines.append("")

    r3 = results.get("r3", {})
    lines.append("## 3. Experiment R3 — Ablation Metaheuristic & Time-Budget")
    lines.append("")
    if r3.get("status") != "COMPLETED":
        lines.append(f"- Trạng thái: `{r3.get('status', 'NOT_SELECTED')}`")
    else:
        lines.extend(
            [
                "### 3.1 So sánh Metaheuristic (`time_limit = 2000 ms`)",
                "",
                "| Stops | Metaheuristic | Mean Distance (km) | Mean Latency (ms) | P95 Latency (ms) | Default |",
                "|---:|---|---:|---:|---:|---|",
            ]
        )
        for r in r3["metaheuristic_comparison"]:
            mark = "Prod" if r["is_production_default"] else ""
            lines.append(
                f"| {r['stops']} | `{r['metaheuristic']}` | {r['mean_km']} | {r['mean_ms']} | {r['p95_ms']} | {mark} |"
            )
        lines.extend(
            [
                "",
                "### 3.2 Quality–Latency Trade-off của `GUIDED_LOCAL_SEARCH`",
                "",
                "| Stops | Time Budget (ms) | Mean Distance (km) | Actual Latency (ms) |",
                "|---:|---:|---:|---:|",
            ]
        )
        for b in r3["time_budget_tradeoff"]:
            lines.append(f"| {b['stops']} | {b['time_limit_ms']} | {b['mean_km']} | {b['mean_ms']} |")
        lines.append("")
        if "r3_metaheuristic_tradeoff.png" in charts:
            lines.append("![R3 Metaheuristic Tradeoff](charts/r3_metaheuristic_tradeoff.png)")
            lines.append("")

    r4 = results.get("r4", {})
    lines.append("## 4. Experiment R4 — Constraints, Edge Cases & Resilience")
    lines.append("")
    if r4.get("status") != "COMPLETED":
        lines.append(f"- Trạng thái: `{r4.get('status', 'NOT_SELECTED')}`")
    else:
        lines.extend(
            [
                f"- **Kết quả:** `{r4['passed']}/{r4['total']} PASSED`",
                "",
                "| Case ID | Nhóm | Mô tả | Chi tiết | Latency (ms) | Result |",
                "|---|---|---|---|---:|---|",
            ]
        )
        for c in r4["cases"]:
            badge = "PASS" if c["passed"] else "FAIL"
            lines.append(
                f"| `{c['case_id']}` | `{c['category']}` | {c['description']} | `{c['detail']}` | {c['latency_ms']} | **{badge}** |"
            )
        lines.append("")

    r5 = results.get("r5", {})
    lines.append("## 5. Experiment R5 — Scalability & Concurrency")
    lines.append("")
    if r5.get("status") != "COMPLETED":
        lines.append(f"- Trạng thái: `{r5.get('status', 'NOT_SELECTED')}`")
    else:
        lines.extend(
            [
                "### 5.1 Scaling theo số điểm dừng (`N = 5..100`)",
                "",
                "| Stops (N) | Matrix (ms) | Solver P50 (ms) | Solver P95 (ms) | Solver Max (ms) | <= 5s SLA |",
                "|---:|---:|---:|---:|---:|---|",
            ]
        )
        for s in r5["size_scaling"]:
            sla = "PASS" if s["under_5s_sla"] else "FAIL"
            lines.append(
                f"| {s['stops']} | {s['matrix_ms_mean']} | {s['solver_p50_ms']} | "
                f"{s['solver_p95_ms']} | {s['solver_max_ms']} | **{sla}** |"
            )
        lines.extend(
            [
                "",
                "### 5.2 Concurrency Batch 50 Routes (`N = 20` stops)",
                "",
                "| Workers | Routes | Wall Time (s) | Throughput (routes/s) | Speedup | Route P50 (ms) | Route P95 (ms) |",
                "|---:|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for c in r5["concurrency_batch"]:
            lines.append(
                f"| {c['workers']} | {c['routes']} | {c['wall_time_s']} | {c['throughput_routes_per_s']} | "
                f"{c['speedup']}x | {c['p50_ms']} | {c['p95_ms']} |"
            )
        lines.append("")
        if "r5_scalability_concurrency.png" in charts:
            lines.append("![R5 Scalability & Concurrency](charts/r5_scalability_concurrency.png)")
            lines.append("")

    return "\n".join(lines) + "\n"


def _collect_environment() -> dict[str, Any]:
    import ortools

    return {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "os": f"{platform.system()} {platform.release()}",
        "machine": platform.machine(),
        "python_version": platform.python_version(),
        "cpu_count": os.cpu_count(),
        "ortools_version": getattr(ortools, "__version__", "unknown"),
        "numpy_version": np.__version__,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run LogiX Route Optimization Benchmarks (R1-R5).")
    parser.add_argument(
        "--experiments",
        default="r1,r2,r3,r4,r5",
        help="Comma-separated experiments to run (default: r1,r2,r3,r4,r5)",
    )
    parser.add_argument(
        "--workers",
        default="1,2,4,8",
        help="Comma-separated worker counts for R5 (default: 1,2,4,8)",
    )
    parser.add_argument("--no-charts", action="store_true", help="Skip generating PNG charts.")
    args = parser.parse_args()

    selected = {x.strip().lower() for x in args.experiments.split(",") if x.strip()}
    workers_list = [int(w.strip()) for w in args.workers.split(",") if w.strip()]

    DOCS_DIR.mkdir(parents=True, exist_ok=True)
    env_info = _collect_environment()
    results: dict[str, Any] = {}

    if "r1" in selected:
        results["r1"] = run_r1()
    if "r2" in selected:
        results["r2"] = run_r2()
    if "r3" in selected:
        results["r3"] = run_r3()
    if "r4" in selected:
        results["r4"] = run_r4()
    if "r5" in selected:
        results["r5"] = run_r5(workers_list)

    charts: list[str] = []
    if not args.no_charts:
        charts = generate_charts(results)

    (DOCS_DIR / "environment.json").write_text(
        json.dumps(env_info, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (DOCS_DIR / "route_benchmark_results.json").write_text(
        json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (DOCS_DIR / "ROUTE-BENCHMARK-REPORT.md").write_text(
        render_markdown_report(env_info, results, charts), encoding="utf-8"
    )

    print(f"\n[Done] Báo cáo Route Benchmark đã được lưu tại: {DOCS_DIR}")
    if charts:
        print(f"  Charts ({len(charts)}): {', '.join(charts)}")

    r4 = results.get("r4", {})
    if r4 and r4.get("failed", 0) > 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
