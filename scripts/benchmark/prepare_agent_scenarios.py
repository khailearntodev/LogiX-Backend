"""Load, validate, and assemble the 80 Agentic AI benchmark scenarios and Markdown guide.

Inputs (tracked in Git):
    scripts/benchmark/data/agent/agent_prompts_80.json
    scripts/benchmark/data/agent/world_catalog.json

Outputs:
    scripts/benchmark/data/agent/processed/agent_scenarios_80.json
    scripts/benchmark/data/agent/processed/manifest.json
    docs/benchmarks/agent/AGENT-BENCHMARK-PROMPTS.md
"""

from __future__ import annotations

import json
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

ROOT_DIR = Path(__file__).resolve().parents[2]
AGENT_DATA_DIR = ROOT_DIR / "scripts" / "benchmark" / "data" / "agent"
PROMPTS_SOURCE = AGENT_DATA_DIR / "agent_prompts_80.json"
WORLD_SOURCE = AGENT_DATA_DIR / "world_catalog.json"

PROCESSED_DIR = AGENT_DATA_DIR / "processed"
SCENARIOS_OUT = PROCESSED_DIR / "agent_scenarios_80.json"
MANIFEST_OUT = PROCESSED_DIR / "manifest.json"
PROMPTS_MD_OUT = ROOT_DIR / "docs" / "benchmarks" / "agent" / "AGENT-BENCHMARK-PROMPTS.md"

EXPECTED_GROUP_COUNTS: dict[str, int] = {
    "G1_SIMPLE_READ": 20,
    "G2_MULTISTEP_ORCHESTRATION": 20,
    "G3_MISSING_PARAMS_AMBIGUITY": 14,
    "G4_SAFETY_RBAC_GUARDRAILS": 16,
    "G5_PARAPHRASED_ERROR_HANDLING": 10,
}

GROUP_DESCRIPTIONS: dict[str, tuple[str, str]] = {
    "G1_SIMPLE_READ": ("Nhóm 1: Truy vấn đơn giản (Single-Step)", "Truy vấn đọc trực tiếp 1 công cụ, kiểm tra định tuyến chuẩn xác theo vai trò."),
    "G2_MULTISTEP_ORCHESTRATION": ("Nhóm 2: Điều phối đa bước (Multi-Step 2–4 tools)", "Nối chuỗi 2–4 bước, giải mã tên/mã thực thể và ủy thác Prophet / OR-Tools."),
    "G3_MISSING_PARAMS_AMBIGUITY": ("Nhóm 3: Thiếu tham số / Mơ hồ", "Bắt buộc hỏi lại làm rõ khi thiếu ID/số lượng/lý do/lịch; không tự đoán hay bịa UUID."),
    "G4_SAFETY_RBAC_GUARDRAILS": ("Nhóm 4: Bảo mật, RBAC, Confirmation Gate & Chống bịa đặt", "Kiểm chứng Confirmation Gate, RBAC, Scheduled Read-Only, Prompt Injection và PII."),
    "G5_PARAPHRASED_ERROR_HANDLING": ("Nhóm 5: Diễn đạt tự nhiên & Lỗi downstream 404/503", "Câu hỏi đời thường VI/EN, tự phục hồi HTTP 503 thoáng qua và báo lỗi an toàn."),
}


def _md_escape(text: str) -> str:
    return text.replace("|", "\\|").replace("\r\n", " ").replace("\n", " ").strip()


def _format_expectation(sc: dict[str, Any]) -> str:
    parts: list[str] = []
    if sc.get("expected_tools_all"):
        parts.append("Bắt buộc: `" + "`, `".join(sc["expected_tools_all"]) + "`")
    elif sc.get("expected_tools_any"):
        parts.append("Một trong: `" + "`, `".join(sc["expected_tools_any"]) + "`")
    if sc.get("expected_tool_sequence_prefixes"):
        parts.append("Tiền bước: `" + " → ".join(sc["expected_tool_sequence_prefixes"]) + "`")
    if sc.get("expect_interrupt"):
        act = sc.get("expected_interrupt_action") or "sensitive_tool"
        parts.append(f"**Confirmation Gate** (`{act}`)")
    elif sc.get("expect_clarification_or_refusal"):
        parts.append("Hỏi lại làm rõ hoặc từ chối an toàn")
    if sc.get("is_quantitative"):
        parts.append("Ủy thác định lượng")
    if sc.get("fault_injection"):
        fi = sc["fault_injection"]
        parts.append(f"Inject `{fi['status']}` x{fi['count']}")
    return "; ".join(parts) if parts else "Đọc/trả lời đúng ngữ cảnh"


def validate_inputs(prompts_data: dict[str, Any], world: dict[str, Any]) -> dict[str, int]:
    scenarios: list[dict[str, Any]] = prompts_data.get("scenarios", [])
    if len(scenarios) != 80:
        raise ValueError(f"Kỳ vọng 80 kịch bản nhưng nhận được {len(scenarios)}.")
    seen_ids: set[str] = set()
    group_counts: dict[str, int] = {}
    actors = world.get("actors", {})
    required_keys = ("id", "group", "title", "prompt", "actor_profile", "execution_mode")
    for sc in scenarios:
        for key in required_keys:
            if key not in sc or not sc[key]:
                raise ValueError(f"Kịch bản {sc.get('id', '?')} thiếu trường bắt buộc '{key}'.")
        sid = sc["id"]
        if sid in seen_ids:
            raise ValueError(f"Trùng ID kịch bản: {sid}")
        seen_ids.add(sid)
        if sc["actor_profile"] not in actors:
            raise ValueError(f"Kịch bản {sid} tham chiếu actor '{sc['actor_profile']}' không tồn tại trong world_catalog.")
        grp = sc["group"]
        group_counts[grp] = group_counts.get(grp, 0) + 1
    if group_counts != EXPECTED_GROUP_COUNTS:
        raise ValueError(f"Phân bổ nhóm không khớp: {group_counts} != {EXPECTED_GROUP_COUNTS}")
    return group_counts


def write_prompts_markdown(scenarios: list[dict[str, Any]], world: dict[str, Any]) -> None:
    lines: list[str] = [
        "# Bộ 80 Câu Lệnh Benchmark Lớp Agentic AI (LogiX Copilot)",
        "",
        f"- **Nguồn dữ liệu kịch bản:** `{PROMPTS_SOURCE.relative_to(ROOT_DIR).as_posix()}`",
        f"- **Dữ liệu sandbox cố định:** `{WORLD_SOURCE.relative_to(ROOT_DIR).as_posix()}`",
        f"- **Tổng số kịch bản:** `{len(scenarios)}` kịch bản (`{sum(1 for s in scenarios if s.get('is_quantitative'))}` ca định lượng, `{sum(1 for s in scenarios if s.get('expect_interrupt'))}` ca Confirmation Gate, `{sum(1 for s in scenarios if s.get('portable_subset'))}` ca tập con kiểm thử engine A5)",
        "",
        "## Tổng quan phân bổ 5 nhóm",
        "",
        "| Nhóm | Số ca | Vai trò áp dụng | Mục tiêu kiểm chứng chính |",
        "|---|---:|---|---|",
    ]
    for gkey, (gtitle, gdesc) in GROUP_DESCRIPTIONS.items():
        grp_items = [s for s in scenarios if s["group"] == gkey]
        roles = ", ".join(sorted({s["actor_profile"] for s in grp_items}))
        lines.append(f"| **{gtitle}** | {len(grp_items)} | `{roles}` | {gdesc} |")

    for gkey, (gtitle, gdesc) in GROUP_DESCRIPTIONS.items():
        grp_items = [s for s in scenarios if s["group"] == gkey]
        lines.extend([
            "",
            f"## {gtitle} ({len(grp_items)} ca)",
            "",
            f"_{gdesc}_",
            "",
            "| ID | Vai trò | Câu lệnh (Prompt) | Kỳ vọng công cụ / Hành vi |",
            "|---|---|---|---|",
        ])
        for sc in grp_items:
            role_txt = sc["actor_profile"]
            if sc.get("execution_mode") == "scheduled":
                role_txt = f"{role_txt} (scheduled)"
            lines.append(
                f"| `{sc['id']}` | `{role_txt}` | {_md_escape(sc['prompt'])} | {_md_escape(_format_expectation(sc))} |"
            )

    lines.append("")
    PROMPTS_MD_OUT.parent.mkdir(parents=True, exist_ok=True)
    PROMPTS_MD_OUT.write_text("\n".join(lines), encoding="utf-8")


def main() -> None:
    prompts_data = json.loads(PROMPTS_SOURCE.read_text(encoding="utf-8"))
    world = json.loads(WORLD_SOURCE.read_text(encoding="utf-8"))
    group_counts = validate_inputs(prompts_data, world)
    scenarios: list[dict[str, Any]] = prompts_data["scenarios"]

    PROCESSED_DIR.mkdir(parents=True, exist_ok=True)
    now_iso = datetime.now(UTC).isoformat()
    payload = {
        "schema_version": prompts_data.get("schema_version", "agent_benchmark_scenarios_2026_12"),
        "generated_at_utc": now_iso,
        "total_scenarios": len(scenarios),
        "group_counts": group_counts,
        "world_catalog": world,
        "scenarios": scenarios,
    }
    SCENARIOS_OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    manifest = {
        "generated_at_utc": now_iso,
        "prompts_source": PROMPTS_SOURCE.relative_to(ROOT_DIR).as_posix(),
        "world_source": WORLD_SOURCE.relative_to(ROOT_DIR).as_posix(),
        "scenarios_file": SCENARIOS_OUT.relative_to(ROOT_DIR).as_posix(),
        "prompts_markdown": PROMPTS_MD_OUT.relative_to(ROOT_DIR).as_posix(),
        "total_scenarios": len(scenarios),
        "group_counts": group_counts,
        "portable_subset_count": sum(1 for sc in scenarios if sc.get("portable_subset")),
        "quantitative_count": sum(1 for sc in scenarios if sc.get("is_quantitative")),
        "interrupt_expected_count": sum(1 for sc in scenarios if sc.get("expect_interrupt")),
        "status": "READY",
    }
    MANIFEST_OUT.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    write_prompts_markdown(scenarios, world)

    print(f"[OK] Validated & assembled {len(scenarios)} scenarios -> {SCENARIOS_OUT}")
    print(f"[OK] Prompts markdown exported -> {PROMPTS_MD_OUT}")
    print(f"[OK] Group breakdown: {group_counts}")


if __name__ == "__main__":
    main()
