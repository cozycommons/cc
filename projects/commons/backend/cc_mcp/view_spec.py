"""The Cozy Wabi presentation contract shared with the web renderer."""

import json
import math
from decimal import Decimal

VIEW_RESOURCE_URI = "ui://commons/view-v1.html"
MAX_BYTES = 16_384
MAX_ELEMENTS = 128
MAX_DEPTH = 12
MAX_SAFE_INTEGER = 9_007_199_254_740_991
INVALID_SPEC = "Invalid Cozy Wabi view spec."
KEY_PATTERN = r"^(?!\$)(?!(?:__proto__|constructor|prototype)$)"


def _text(maximum, minimum=0):
    return {"type": "string", "minLength": minimum, "maxLength": maximum}


def _enum(*values):
    return {"type": "string", "enum": list(values)}


def _array(items, maximum, minimum=0):
    return {"type": "array", "items": items, "minItems": minimum, "maxItems": maximum}


def _object(properties, *required):
    return {"type": "object", "properties": properties, "required": list(required), "additionalProperties": False}


_ID = {"type": "string", "minLength": 1}
_SHORT_ID = _text(40, 1)
_NUMBER = {"type": "number", "minimum": -MAX_SAFE_INTEGER, "maximum": MAX_SAFE_INTEGER}
_BOOLEAN = {"type": "boolean"}
_CELL = {"anyOf": [_text(1000), _NUMBER, _BOOLEAN, {"type": "null"}]}
_COLUMN = _object({"key": _SHORT_ID, "label": _text(80), "align": _enum("left", "right")}, "key", "label")
_TAB = _object({"id": _SHORT_ID, "label": _text(60)}, "id", "label")
_POINT = _object({"label": _text(60), "value": _NUMBER}, "label", "value")
_CONTAINERS = {"Card", "Stack", "Tabs"}

_PROPS = {
    "Card": _object({"title": _text(120), "description": _text(300)}),
    "Stack": _object({"direction": _enum("vertical", "horizontal"), "gap": _enum("sm", "md", "lg"), "wrap": _BOOLEAN}),
    "Metric": _object({
        "label": _text(80), "value": _text(80), "detail": _text(160),
        "tone": _enum("neutral", "positive", "warning", "danger"),
    }, "label", "value"),
    "Callout": _object({
        "title": _text(120), "text": _text(600), "tone": _enum("neutral", "info", "positive", "warning"),
    }, "text"),
    "Text": _object({"content": _text(1000), "variant": _enum("body", "muted", "heading", "mono")}, "content"),
    "Badge": _object({"label": _text(60), "variant": _enum("default", "secondary", "outline")}, "label"),
    "Divider": _object({}),
    "Table": _object({
        "caption": _text(120), "columns": _array(_COLUMN, 8, 1),
        "rows": _array({
            "type": "object", "propertyNames": {**_SHORT_ID, "pattern": KEY_PATTERN}, "additionalProperties": _CELL,
        }, 100),
        "filterable": _BOOLEAN,
    }, "columns", "rows"),
    "Tabs": _object({"tabs": _array(_TAB, 8, 1), "defaultTab": _SHORT_ID}, "tabs"),
    "BarChart": _object({
        "title": _text(120), "data": _array(_POINT, 100, 1), "valueLabel": _text(60), "unit": _text(16),
    }, "data"),
}

VIEW_SPEC_JSON_SCHEMA = {
    **_object({
        "root": _ID,
        "elements": {
            "type": "object", "minProperties": 1, "maxProperties": MAX_ELEMENTS,
            "propertyNames": {**_ID, "pattern": KEY_PATTERN},
            "additionalProperties": {"oneOf": [
                _object({
                    "type": _enum(name),
                    "props": props,
                    "children": _array(_ID, MAX_ELEMENTS if name in _CONTAINERS else 0),
                }, "type", "props")
                for name, props in _PROPS.items()
            ]},
        },
    }, "root", "elements"),
    "description": (
        "A presentation-only Cozy Wabi spec, limited to 16,384 UTF-8 bytes and 12 levels of JSON and tree depth. "
        "Elements form one rooted tree with every element referenced once. Tabs need unique IDs and one child "
        "per tab, in order. defaultTab must name a tab. Table column keys must be unique. "
        "Strings are plain text. Numbers must stay within JavaScript safe-integer bounds "
        "(-9007199254740991 to 9007199254740991); use strings for exact identifiers outside that range. "
        "Actions, expressions, and URL properties are unavailable."
    ),
}


def _require(condition):
    if not condition:
        raise ValueError(INVALID_SPEC)


def _number_text(value):
    """Match the browser's compact JSON representation of a finite binary64 number."""
    if value == 0:
        return "0"
    shortest = repr(value)
    if 1e-6 <= abs(value) < 1e21:
        return format(Decimal(shortest), "f").removesuffix(".0")
    mantissa, exponent = shortest.split("e")
    return f"{mantissa.removesuffix('.0')}e{int(exponent):+d}"


def _snapshot(spec):
    remaining = MAX_BYTES

    def spend(size):
        nonlocal remaining
        remaining -= size
        _require(remaining >= 0)

    def spend_string(value):
        _require(len(value) <= remaining)
        try:
            spend(len(json.dumps(value, ensure_ascii=False).encode("utf-8")))
        except UnicodeEncodeError:
            raise ValueError(INVALID_SPEC) from None

    def copy(value, depth):
        kind = type(value)
        if kind is str:
            spend_string(value)
            return value
        if value is None or kind is bool:
            spend(5 if value is False else 4)
            return value
        if kind is int:
            _require(abs(value) <= MAX_SAFE_INTEGER)
            spend(len(str(value)))
            return value
        if kind is float:
            _require(math.isfinite(value) and abs(value) <= MAX_SAFE_INTEGER)
            spend(len(_number_text(value)))
            return int(value) if value.is_integer() else value

        _require(depth <= MAX_DEPTH and kind in (list, dict))
        spend(2 + max(0, len(value) - 1))
        if kind is list:
            return [copy(item, depth + 1) for item in value]
        result = {}
        for key, item in value.items():
            _require(type(key) is str and key not in {"__proto__", "constructor", "prototype"} and not key.startswith("$"))
            spend_string(key)
            spend(1)
            result[key] = copy(item, depth + 1)
        return result

    return copy(spec, 1)


def _matches(value, schema):
    if "anyOf" in schema:
        return any(_matches(value, option) for option in schema["anyOf"])
    kind = schema["type"]
    if kind == "string":
        if type(value) is not str:
            return False
        length = len(value)
        return (schema.get("minLength", 0) <= length <= schema.get("maxLength", MAX_BYTES)
                and ("enum" not in schema or value in schema["enum"]))
    if kind == "number":
        return type(value) in (int, float)
    if kind == "boolean":
        return type(value) is bool
    if kind == "null":
        return value is None
    if kind == "array":
        return (type(value) is list and schema["minItems"] <= len(value) <= schema["maxItems"]
                and all(_matches(item, schema["items"]) for item in value))
    if type(value) is not dict:
        return False
    if "propertyNames" in schema:
        return all(_matches(key, schema["propertyNames"]) and _matches(item, schema["additionalProperties"])
                   for key, item in value.items())
    properties = schema["properties"]
    return (set(schema["required"]) <= value.keys() <= properties.keys()
            and all(_matches(item, properties[key]) for key, item in value.items()))


def validate_view_spec(spec):
    """Copy the tool's JSON object and enforce the renderer's input limits."""
    clean = _snapshot(spec)
    _require(type(clean) is dict and clean.keys() == {"root", "elements"})
    root, elements = clean["root"], clean["elements"]
    _require(_matches(root, _ID) and type(elements) is dict and 1 <= len(elements) <= MAX_ELEMENTS)

    for element_id, element in elements.items():
        _require(_matches(element_id, _ID) and type(element) is dict
                 and {"type", "props"} <= element.keys() <= {"type", "props", "children"})
        name, props = element["type"], element["props"]
        children = element.get("children", [])
        _require(type(name) is str and name in _PROPS and _matches(props, _PROPS[name]))
        _require(_matches(children, _array(_ID, MAX_ELEMENTS if name in _CONTAINERS else 0)))
        if name == "Tabs":
            ids = {tab["id"] for tab in props["tabs"]}
            _require(len(ids) == len(props["tabs"]) == len(children)
                     and ("defaultTab" not in props or props["defaultTab"] in ids))
        if name == "Table":
            _require(len({column["key"] for column in props["columns"]}) == len(props["columns"]))

    visited = set()

    def visit(element_id, depth):
        _require(depth <= MAX_DEPTH and element_id in elements and element_id not in visited)
        visited.add(element_id)
        for child in elements[element_id].get("children", []):
            visit(child, depth + 1)

    visit(root, 1)
    _require(len(visited) == len(elements))
    return clean


def _display(value):
    if value is None:
        return "—"
    if type(value) is bool:
        return "Yes" if value else "No"
    if type(value) in (int, float):
        return _number_text(float(value))
    return value


def summarize_view_spec(spec):
    """Summarize a validated spec in display order for text-only clients."""
    lines = []

    def add(*parts):
        lines.extend(part for part in parts if part)

    def visit(element_id):
        element = spec["elements"][element_id]
        name, props = element["type"], element["props"]
        children = element.get("children", [])

        if name == "Card":
            add(props.get("title"), props.get("description"))
        elif name == "Metric":
            add(f'{props["label"]}: {props["value"]}', props.get("detail"))
        elif name == "Callout":
            add(props.get("title"), props["text"])
        elif name == "Text":
            add(props["content"])
        elif name == "Badge":
            add(props["label"])
        elif name == "Table":
            columns = props["columns"]
            add(props.get("caption") or "Table", " | ".join(column["label"] for column in columns))
            for row in props["rows"]:
                add(" | ".join(_display(row.get(column["key"])) for column in columns))
        elif name == "BarChart":
            add(props.get("title") or "Bar chart", props.get("valueLabel"))
            unit = f' {props["unit"]}' if props.get("unit") else ""
            for point in props["data"]:
                add(f'{point["label"]}: {_display(point["value"])}{unit}')
        elif name == "Tabs":
            for tab, child in zip(props["tabs"], children, strict=True):
                add(tab["label"])
                visit(child)
            return

        for child in children:
            visit(child)

    visit(spec["root"])
    return "\n".join(lines) or "Cozy Commons view"
