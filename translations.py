"""Keep upstream's translations attached to messages that branding renames.

gt looks a translation up by a hash of the English message and its context, so renaming either one
orphans it. This recomputes the hash the way generaltranslation's hashSource does, and copies each
translation to the key its branded message will have.
"""
import hashlib
import json
from pathlib import Path
import re

# Both catalogs may hold messages from these packages (`src` in upstream's gt.config.json).
SHARED_SOURCES = ("packages/shared/src", "packages/client-runtime/src")
FORMATS = ("MESSAGE_TREE", "JSX")
CONTEXT = re.compile(r"""\w*context\w*\s*[:=]\s*\{?\s*(["'`])((?:\\.|(?!\1).)*)\1""", re.IGNORECASE)


def _sanitize_jsx(node):
    if isinstance(node, list):
        return [_sanitize_jsx(child) for child in node]
    if not isinstance(node, dict):
        return node
    if "v" in node:
        return {key: node[key] for key in ("k", "v") if node.get(key)}
    result = {}
    if node.get("c"):
        result["c"] = _sanitize_jsx(node["c"])
    data = node.get("d") or {}
    if data.get("b"):
        result["b"] = {key: _sanitize_jsx(value) for key, value in data["b"].items()}
    if data.get("t"):
        result["t"] = data["t"]
    return result


def message_key(message, data_format, context=None):
    data = {"source": _sanitize_jsx(message) if data_format == "JSX" else message, "dataFormat": data_format}
    if context:
        data["context"] = context
    text = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def _contexts(sources):
    found = set()
    for source in sources:
        for path in Path(source).rglob("*.ts*"):
            if ".test." not in path.name:
                found.update(re.sub(r"\\(.)", r"\1", match[2]) for match in CONTEXT.finditer(path.read_text()))
    return sorted(found)


def keep_translations(app, brand):
    """Add branded keys to the app's catalogs. Run before branding: it needs the original English.

    The old keys stay, because shared packages are not branded and still look them up.
    """
    catalogs = Path(app, "src/i18n/translations")
    english = json.loads((catalogs / "en.json").read_text())
    contexts = _contexts((f"{app}/src", *SHARED_SOURCES))
    renamed_contexts = [context for context in contexts if brand(context) != context]
    new_keys = {}
    unexplained = []
    for key, message in english.items():
        branded = json.loads(brand(json.dumps(message, ensure_ascii=False)))
        # Only a renamed context can move a message whose own text stays the same.
        candidates = (None, *contexts) if branded != message else renamed_contexts
        match = next(((data_format, context) for context in candidates for data_format in FORMATS
                      if message_key(message, data_format, context) == key), None)
        if match:
            data_format, context = match
            new_keys[key] = message_key(branded, data_format, context and brand(context))
        elif branded != message:
            unexplained.append(f"  {key} {json.dumps(message, ensure_ascii=False)[:160]}")
    if unexplained:
        raise SystemExit(f"{app}: branding would drop the translations of {len(unexplained)} messages, because their "
                         "catalog keys no longer match translations.py. Compare message_key with upstream's hashSource, "
                         "and check that each message's context is still in the source:\n" + "\n".join(unexplained[:10]))
    if not new_keys:
        raise SystemExit(f"{app}: found no translated messages to brand in {catalogs}")
    for path in catalogs.glob("*.json"):
        catalog = json.loads(path.read_text())
        for old, new in new_keys.items():
            if old in catalog:
                catalog.setdefault(new, catalog[old])
        path.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
