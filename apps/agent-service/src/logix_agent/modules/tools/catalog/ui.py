"""Interactive A2UI v0.9 presentation tool driven dynamically by the frontend catalog schema."""

from __future__ import annotations

import logging
from typing import Any

from ag_ui_a2ui_toolkit import (
    A2UI_OPERATIONS_KEY,
    assemble_ops,
    format_validation_errors,
    validate_a2ui_components,
)
from jsonschema import Draft202012Validator
from pydantic import BaseModel, Field

from logix_agent.modules.registry import (
    RiskLevel,
    ToolContext,
    ToolError,
    ToolRegistry,
    ToolSpec,
)
from logix_agent.modules.tools.a2ui_schema import (
    MAX_A2UI_SCHEMA_BYTES,
    format_a2ui_catalog_prompt,
    parse_a2ui_schema_context,
)

logger = logging.getLogger(__name__)

__all__ = [
    "MAX_A2UI_SCHEMA_BYTES",
    "RenderA2UIIn",
    "RenderA2UIOut",
    "format_a2ui_catalog_prompt",
    "parse_a2ui_schema_context",
    "register",
]


class RenderA2UIIn(BaseModel):
    surfaceId: str = Field(
        ...,
        min_length=1,
        max_length=120,
        description="Unique surface identifier for this UI block.",
    )
    components: list[dict[str, Any]] = Field(
        ...,
        min_length=1,
        max_length=40,
        description=(
            "A2UI v0.9 flat component array. Root component must have id='root'. "
            "Only use component names and property shapes from [AVAILABLE A2UI COMPONENTS]."
        ),
    )
    data: dict[str, Any] | None = Field(
        default=None,
        description="Optional initial data model written to root path '/'.",
    )


class RenderA2UIOut(BaseModel):
    status: str = "rendered"
    surfaceId: str
    catalogId: str
    componentCount: int
    a2ui_operations: list[dict[str, Any]]


def _validate_against_json_schemas(
    components: list[dict[str, Any]],
    catalog: dict[str, Any],
) -> list[dict[str, str]]:
    """Validate every component against the exact JSON Schema supplied by the frontend."""
    catalog_components = catalog.get("components", {})
    errors: list[dict[str, str]] = []

    for idx, comp in enumerate(components):
        ctype = comp.get("component") if isinstance(comp, dict) else None
        schema = catalog_components.get(ctype) if isinstance(ctype, str) else None
        if not isinstance(schema, dict):
            continue
        try:
            validator = Draft202012Validator(schema)
            validation_errors = list(validator.iter_errors(comp))
        except Exception as exc:
            logger.debug("Skipping malformed JSON schema for A2UI component '%s': %s", ctype, exc)
            continue

        for err in validation_errors:
            subpath = ".".join(str(part) for part in err.absolute_path)
            path = f"components[{idx}].{subpath}" if subpath else f"components[{idx}]"
            errors.append(
                {
                    "code": "invalid_prop_type",
                    "path": path,
                    "message": err.message,
                }
            )
    return errors


async def _handle_render_a2ui(ctx: ToolContext, args: BaseModel) -> BaseModel:
    catalog = ctx.a2ui_catalog
    if not isinstance(catalog, dict) or not catalog.get("catalogId") or not catalog.get("components"):
        raise ToolError(
            "A2UI_UNAVAILABLE",
            "No A2UI component catalog was provided by the client.",
        )

    payload = RenderA2UIIn.model_validate(args.model_dump())
    surface_id = payload.surfaceId.strip() or "a2ui-surface"
    catalog_id = str(catalog["catalogId"])

    validation = validate_a2ui_components(
        components=payload.components,
        data=payload.data,
        catalog=catalog,
        validate_bindings=payload.data is not None,
    )
    errors = list(validation["errors"])
    if not errors:
        errors.extend(_validate_against_json_schemas(payload.components, catalog))

    if errors:
        raise ToolError(
            "INVALID_A2UI_SPEC",
            "Invalid A2UI payload — fix these errors and call render_a2ui again:\n"
            + format_validation_errors(errors),
        )

    operations = assemble_ops(
        intent="create",
        surface_id=surface_id,
        catalog_id=catalog_id,
        components=payload.components,
        data=payload.data,
    )
    return RenderA2UIOut(
        surfaceId=surface_id,
        catalogId=catalog_id,
        componentCount=len(payload.components),
        **{A2UI_OPERATIONS_KEY: operations},
    )


def register(registry: ToolRegistry) -> None:
    registry.register(
        ToolSpec(
            name="render_a2ui",
            description=(
                "Render a read-only A2UI v0.9 visual surface in the chat UI using only "
                "the components advertised by the client in [AVAILABLE A2UI COMPONENTS]. "
                "Root component must have id='root'. Never invent data and never use this "
                "tool to replace confirmation previews."
            ),
            input_model=RenderA2UIIn,
            output_model=RenderA2UIOut,
            handler=_handle_render_a2ui,
            required_permission=None,
            risk_level=RiskLevel.READ,
            target_service="ui",
            version="1",
            scheduled_allowed=False,
        )
    )
