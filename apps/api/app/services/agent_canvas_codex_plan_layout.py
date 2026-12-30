"""Place new storyboard cards without moving earlier canvas work."""

from __future__ import annotations

from collections import defaultdict

from app.schemas.agent_canvas import CanvasNodeV2, CanvasPositionV2

_GAP = 70
_SIZE = {"script": (248, 500), "image": (360, 360)}
_COLUMN = {"keyframe": 1, "clip": 2, "film": 3}
_X = (0, 430, 860, 1202)


def _size(node: CanvasNodeV2) -> tuple[int, int]:
    return _SIZE.get(node.node_type, (272, 184))


def _column(node: CanvasNodeV2) -> int:
    return _COLUMN.get(node.metadata.get("codex_plan_purpose"), 0)


def _vacant_row(top, cards, occupied):
    """Slide the whole group down past any intersecting padded rectangles."""
    while True:
        lower = max(
            (
                y + h + _GAP
                for x, y, w, h in occupied
                for left, width, height in cards
                if x < left + width + _GAP
                and left < x + w + _GAP
                and y < top + height + _GAP
                and top < y + h + _GAP
            ),
            default=top,
        )
        if lower == top:
            return top
        top = lower


def place_cards(
    nodes: dict[str, CanvasNodeV2],
    fresh: dict[str, CanvasNodeV2],
    shots: dict[str, int],
    dependencies: dict[str, list[str]],
) -> None:
    """Use a shared row for each shot and a column after all its dependencies."""
    if not fresh:
        return
    occupied = [(node.position.x, node.position.y, *_size(node)) for node in nodes.values()]
    columns = {}
    rows = {}
    for key, node in nodes.items():
        if node.metadata.get("codex_plan_purpose"):
            columns.setdefault(_column(node), node.position.x)
            if key in shots:
                rows[shots[key]] = node.position.y
    if columns:
        anchor = min(columns)
        origin = columns[anchor] - _X[anchor]
    else:
        origin = max((x + w + _GAP for x, _, w, _ in occupied), default=0)

    positions = {key: node.position.x for key, node in nodes.items()}
    by_shot = defaultdict(list)
    singles = []
    for key, parents in dependencies.items():
        if key not in fresh:
            continue
        col = _column(fresh[key])
        left = columns.get(col, origin + _X[col])
        for parent in parents:
            source = fresh.get(parent) or nodes[parent]
            left = max(left, positions[parent] + _size(source)[0] + _GAP)
        positions[key] = left
        if key in shots:
            by_shot[shots[key]].append(key)
        else:
            singles.append((0, [key]))

    cursor = max(rows.values(), default=-430) + 430
    for number, keys in [*singles, *sorted(by_shot.items())]:
        keys.sort(key=lambda key: _column(fresh[key]))
        cards = []
        for key in keys:
            left = positions[key]
            if cards:
                x, w, _ = cards[-1]
                left = max(left, x + w + _GAP)
            cards.append((left, *_size(fresh[key])))
        top = rows.get(number, cursor) if number else 0
        top = _vacant_row(top, cards, occupied)
        for key, (x, w, h) in zip(keys, cards, strict=True):
            fresh[key].position = CanvasPositionV2(x=x, y=top)
            occupied.append((x, top, w, h))
        if number:
            cursor = max(cursor, top + 430)
