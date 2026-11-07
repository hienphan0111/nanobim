"""Regenerate every bridge payload/result from its source schema, including existing methods."""

import json
from pathlib import Path


CONTRACTS = Path(__file__).resolve().parents[1] / "contracts"
SCHEMAS = CONTRACTS / "schemas"


def dereference(value, current_file=None, stack=()):
    if isinstance(value, list):
        return [dereference(item, current_file, stack) for item in value]
    if not isinstance(value, dict):
        return value
    if "$ref" not in value:
        return {key: dereference(item, current_file, stack) for key, item in value.items()}

    filename, _, fragment = value["$ref"].partition("#")
    filename = filename or current_file
    reference = (filename, fragment)
    if reference in stack:
        raise ValueError(f"Cyclic schema reference: {reference}")
    target = json.loads((SCHEMAS / filename).read_text(encoding="utf-8"))
    if fragment:
        for part in fragment.split("/")[1:]:
            target = target[part.replace("~1", "/").replace("~0", "~")]
    else:
        target = {key: item for key, item in target.items() if key != "$schema"}
    resolved = dereference(target, filename, (*stack, reference))
    siblings = {key: item for key, item in value.items() if key != "$ref"}
    if siblings:
        # $ref siblings also constrain the value; do not overwrite referenced constraints.
        return {"allOf": [resolved, dereference(siblings, current_file, stack)]}
    return resolved


def generate_bundle():
    bridge = json.loads((CONTRACTS / "desktop-bridge.json").read_text(encoding="utf-8"))
    for entry in bridge["entries"]:
        for key in ("payloadSchema", "resultSchema"):
            entry[key] = dereference(entry[key])
    return json.dumps(bridge, ensure_ascii=False, indent=2) + "\n"


if __name__ == "__main__":
    (CONTRACTS / "desktop-bridge.bundled.json").write_text(
        generate_bundle(), encoding="utf-8", newline="\n"
    )
