"""Stdlib-only helpers for parsing and formatting client-supplied A2UI component schemas.

Kept outside ``logix_agent.modules.tools.catalog`` to avoid circular imports with
``schedules.service`` when ``planner.nodes`` or ``agui.router`` loads at startup.
"""

from __future__ import annotations

import json
from typing import Any

MAX_A2UI_SCHEMA_BYTES = 250_000


def _unwrap_component_schema(raw: Any) -> dict[str, Any] | None:
    """Flatten A2UI v0.9 inline schema (`allOf` with external `$ref`) into a standalone JSON Schema.

    Keeps `properties` and `required` at the schema root so internal `$ref` pointers
    (e.g. `#/properties/accessibility/properties/label`) continue to resolve cleanly.
    """
    if not isinstance(raw, dict):
        return None

    properties: dict[str, Any] = {}
    required: list[str] = []

    all_of = raw.get("allOf")
    if isinstance(all_of, list):
        for entry in all_of:
            if not isinstance(entry, dict) or "$ref" in entry:
                continue
            sub_props = entry.get("properties")
            if isinstance(sub_props, dict):
                properties.update(sub_props)
            sub_req = entry.get("required")
            if isinstance(sub_req, list):
                for key in sub_req:
                    if isinstance(key, str) and key not in required:
                        required.append(key)
    else:
        raw_props = raw.get("properties")
        if isinstance(raw_props, dict):
            properties.update(raw_props)
        raw_req = raw.get("required")
        if isinstance(raw_req, list):
            for key in raw_req:
                if isinstance(key, str) and key not in required:
                    required.append(key)

    if not properties:
        return None

    return {
        "type": "object",
        "properties": properties,
        "required": required,
    }


def parse_a2ui_schema_context(raw_schema: Any) -> dict[str, Any] | None:
    """Parse and sanitize the A2UI component schema sent by the frontend in RunAgentInput.context."""
    if raw_schema is None:
        return None

    parsed: Any
    if isinstance(raw_schema, str):
        if not raw_schema.strip() or len(raw_schema) > MAX_A2UI_SCHEMA_BYTES:
            return None
        try:
            parsed = json.loads(raw_schema)
        except ValueError:
            return None
    elif isinstance(raw_schema, dict):
        parsed = raw_schema
    else:
        return None

    if not isinstance(parsed, dict):
        return None

    catalog_id = parsed.get("catalogId")
    raw_components = parsed.get("components")
    if not isinstance(catalog_id, str) or not catalog_id.strip():
        return None
    if not isinstance(raw_components, dict) or not raw_components:
        return None

    normalized_components: dict[str, dict[str, Any]] = {}
    for comp_name, comp_schema in raw_components.items():
        if not isinstance(comp_name, str) or not comp_name.strip():
            continue
        unwrapped = _unwrap_component_schema(comp_schema)
        if unwrapped is not None:
            normalized_components[comp_name] = unwrapped

    if not normalized_components:
        return None

    return {
        "catalogId": catalog_id.strip(),
        "components": normalized_components,
    }


def _compact_schema_for_prompt(schema: dict[str, Any]) -> dict[str, Any]:
    """Drop verbose accessibility metadata when advertising the FE catalog to the LLM."""
    raw_props = schema.get("properties")
    props = (
        {k: v for k, v in raw_props.items() if k != "accessibility"}
        if isinstance(raw_props, dict)
        else {}
    )
    return {
        "required": schema.get("required", []),
        "properties": props,
    }


def format_a2ui_catalog_prompt(a2ui_catalog: dict[str, Any]) -> str:
    """Render the FE-provided catalog into a compact system-prompt block."""
    catalog_id = a2ui_catalog.get("catalogId", "")
    components = a2ui_catalog.get("components", {})
    lines = [
        "[AVAILABLE A2UI COMPONENTS]",
        f"Catalog ID: {catalog_id}",
        "Use ONLY these component names and JSON schemas when calling `render_a2ui` (root MUST have id='root'):",
    ]
    for name, schema in components.items():
        compact = json.dumps(
            _compact_schema_for_prompt(schema),
            separators=(",", ":"),
            ensure_ascii=False,
        )
        lines.append(f"- {name}: {compact}")
    lines.append("[/AVAILABLE A2UI COMPONENTS]")
    return "\n".join(lines)
