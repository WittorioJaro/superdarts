"""Regulation dartboard geometry matching Superdarts's board-geometry.ts."""

from __future__ import annotations

import itertools
import math
from typing import Any

# Clockwise from 12 o'clock (exact match to src/lib/darts/board.ts).
BOARD_ORDER: tuple[int, ...] = (
    20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5
)

# Regulation ring radii normalized to outer double wire = 1.0 (170 mm).
BOARD_RADIUS_MM = 170.0
RINGS = {
    "bull": 6.35 / BOARD_RADIUS_MM,
    "outer_bull": 15.9 / BOARD_RADIUS_MM,
    "treble_in": 99.0 / BOARD_RADIUS_MM,
    "treble_out": 107.0 / BOARD_RADIUS_MM,
    "double_in": 162.0 / BOARD_RADIUS_MM,
    "double_out": 1.0,
}

# All 63 canonical beds: S/D/T 1..20, 25 (outer bull), Bull (50), Miss.
ALL_BEDS: tuple[tuple[int, int], ...] = (
    tuple((s, m) for s in range(1, 21) for m in (1, 2, 3))
    + ((25, 1), (25, 2), (0, 0))
)


def bed_key(s: int, m: int) -> str:
    if m == 0 or s == 0:
        return "M"
    if s == 25:
        return "BULL" if m == 2 else "25"
    prefix = {1: "S", 2: "D", 3: "T"}.get(m, "S")
    return f"{prefix}{s}"


def normalize_dart(d: dict[str, Any]) -> dict[str, int]:
    s = int(d.get("s", 0))
    m = int(d.get("m", 0))
    if m == 0 or s == 0:
        return {"s": 0, "m": 0}
    if s == 25:
        return {"s": 25, "m": 2 if m >= 2 else 1}
    s = max(1, min(20, s))
    m = max(1, min(3, m))
    return {"s": s, "m": m}


def canonical_to_bed(u: float, v: float) -> dict[str, int]:
    """
    Map canonical unit-circle board coordinates (u, v) to {s, m}.
    Origin (0, 0) is bull center; +u is right (3 o'clock), +v is down (6 o'clock),
    and r = 1.0 is the outer double wire.
    """
    r = math.hypot(u, v)
    if r > RINGS["double_out"]:
        return {"s": 0, "m": 0}
    if r <= RINGS["bull"]:
        return {"s": 25, "m": 2}
    if r <= RINGS["outer_bull"]:
        return {"s": 25, "m": 1}

    # Angle clockwise from 12 o'clock (-v axis), in [0, 360).
    deg = (math.degrees(math.atan2(u, -v)) + 360.0) % 360.0
    sector_idx = int(((deg + 9.0) % 360.0) // 18.0)
    s = BOARD_ORDER[sector_idx]

    if RINGS["double_in"] <= r <= RINGS["double_out"]:
        m = 2
    elif RINGS["treble_in"] <= r <= RINGS["treble_out"]:
        m = 3
    else:
        m = 1
    return {"s": s, "m": m}


def bed_center_uv(s: int, m: int) -> tuple[float, float]:
    """Canonical (u, v) centroid for a dart bed, useful for weak-label guidance & matching."""
    if m == 0 or s == 0:
        return (0.0, -1.12)
    if s == 25:
        if m == 2:
            return (0.0, 0.0)
        r = 0.5 * (RINGS["bull"] + RINGS["outer_bull"])
        return (0.0, -r)

    idx = BOARD_ORDER.index(s)
    rad = math.radians(idx * 18.0)
    if m == 2:
        r = 0.5 * (RINGS["double_in"] + RINGS["double_out"])
    elif m == 3:
        r = 0.5 * (RINGS["treble_in"] + RINGS["treble_out"])
    else:
        # Outer single is larger & more frequently hit; place centroid mid-outer-single.
        r = 0.5 * (RINGS["treble_out"] + RINGS["double_in"])
    return (r * math.sin(rad), -r * math.cos(rad))


def point_to_bed_distance(u: float, v: float, s: int, m: int) -> float:
    """Approximate canonical distance from point (u, v) to the nearest region of bed (s, m)."""
    r = math.hypot(u, v)
    if m == 0 or s == 0:
        return max(0.0, RINGS["double_out"] - r)
    if s == 25:
        if m == 2:
            return max(0.0, r - RINGS["bull"])
        if r < RINGS["bull"]:
            return RINGS["bull"] - r
        return max(0.0, r - RINGS["outer_bull"])

    # Angular distance to sector wedge [center - 9 deg, center + 9 deg]
    idx = BOARD_ORDER.index(s)
    center_deg = idx * 18.0
    deg = (math.degrees(math.atan2(u, -v)) + 360.0) % 360.0
    ang_diff = abs(((deg - center_deg + 180.0) % 360.0) - 180.0)
    ang_outside = max(0.0, ang_diff - 9.0)
    arc_err = math.radians(ang_outside) * max(r, 0.2)

    if m == 2:
        r_lo, r_hi = RINGS["double_in"], RINGS["double_out"]
    elif m == 3:
        r_lo, r_hi = RINGS["treble_in"], RINGS["treble_out"]
    else:
        # Single covers both inner and outer single bands.
        if RINGS["outer_bull"] <= r <= RINGS["treble_in"] or RINGS["treble_out"] <= r <= RINGS["double_in"]:
            r_err = 0.0
        else:
            r_err = min(
                abs(r - RINGS["outer_bull"]),
                abs(r - RINGS["treble_in"]),
                abs(r - RINGS["treble_out"]),
                abs(r - RINGS["double_in"]),
            )
        return math.hypot(arc_err, r_err)

    r_err = 0.0 if r_lo <= r <= r_hi else min(abs(r - r_lo), abs(r - r_hi))
    return math.hypot(arc_err, r_err)


def multiset_match(predicted: list[dict[str, int]], actual: list[dict[str, int]]) -> bool:
    """Order-invariant multiset equality between predicted and actual visit darts."""
    p_keys = sorted(bed_key(d["s"], d["m"]) for d in predicted)
    a_keys = sorted(bed_key(d["s"], d["m"]) for d in actual)
    return p_keys == a_keys


def unscramble_visit(
    detected_uvs: list[tuple[float, float] | None],
    manual_darts: list[dict[str, int]],
) -> list[dict[str, Any]]:
    """
    Assign unordered manual dart labels to physical dart frames [0..n_frames-1] by minimizing
    total geometric distance from each detected tip (u, v) to the labeled bed.
    When there are more manual labels than physical frames (e.g., a miss never landed on the board),
    evaluates every subset of labels, strongly preferring to drop misses rather than scoring darts.
    """
    n_frames = len(detected_uvs)
    n_labels = len(manual_darts)
    if n_frames == 0 or n_labels == 0:
        return []

    labels = [normalize_dart(d) for d in manual_darts]
    k = min(n_frames, n_labels)
    uvs = detected_uvs[:k]

    best_assignment: tuple[int, ...] = tuple(range(k))
    best_cost = float("inf")
    second_cost = float("inf")
    best_dropped_non_miss = False

    # Try every k-subset of label indices in every order (for <=3 darts, at most 6 permutations).
    for perm in itertools.permutations(range(n_labels), k):
        dropped_indices = [i for i in range(n_labels) if i not in perm]
        # Strongly penalize dropping a non-miss label so misses (bounce-outs/off-board) are dropped first.
        dropped_non_miss = sum(1 for i in dropped_indices if labels[i]["m"] > 0)
        cost = dropped_non_miss * 2.0
        for frame_i, label_i in enumerate(perm):
            uv = uvs[frame_i]
            if uv is None:
                cost += 0.5
            else:
                lbl = labels[label_i]
                cost += point_to_bed_distance(uv[0], uv[1], lbl["s"], lbl["m"])
        if cost < best_cost:
            second_cost = best_cost
            best_cost = cost
            best_assignment = perm
            best_dropped_non_miss = dropped_non_miss > 0
        elif cost < second_cost:
            second_cost = cost

    margin = second_cost - best_cost if second_cost < float("inf") else 1.0
    ambiguous = best_dropped_non_miss or (k > 1 and margin < 0.06)

    out: list[dict[str, Any]] = []
    for frame_i, label_i in enumerate(best_assignment):
        lbl = labels[label_i]
        uv = uvs[frame_i]
        dist = point_to_bed_distance(uv[0], uv[1], lbl["s"], lbl["m"]) if uv is not None else None
        out.append(
            {
                "frame_index": frame_i,
                "label": lbl,
                "bed": bed_key(lbl["s"], lbl["m"]),
                "uv": [round(uv[0], 5), round(uv[1], 5)] if uv is not None else None,
                "distance": round(dist, 5) if dist is not None else None,
                "ambiguous": ambiguous,
            }
        )
    return out
