"""Dataset coverage, diversity metrics, actionable suggestions, and miss gallery."""

from __future__ import annotations

import json
import shutil
import time
from collections import Counter
from pathlib import Path
from typing import Any

from .board import ALL_BEDS, bed_key
from .db import Store

_DISK_CACHE: dict[str, tuple[float, int]] = {}
_DISK_CACHE_TTL_S = 60.0


def _cached_dataset_bytes(data_root: Path) -> int:
    key = str(data_root)
    now = time.monotonic()
    cached = _DISK_CACHE.get(key)
    if cached and (now - cached[0]) < _DISK_CACHE_TTL_S:
        return cached[1]
    disk_bytes = 0
    if data_root.exists():
        for p in data_root.rglob("*"):
            if p.is_file():
                try:
                    disk_bytes += p.stat().st_size
                except OSError:
                    pass
    _DISK_CACHE[key] = (now, disk_bytes)
    return disk_bytes


def compute_dashboard(store: Store, data_root: Path, device_info: dict[str, Any], active_model_id: str | None) -> dict[str, Any]:
    settings = store.get_settings()
    bed_target = int(settings.get("bed_target", 15))
    milestones = sorted(int(m) for m in settings.get("milestones", [25, 100, 250, 500, 1000, 2000]))

    with store._conn() as conn:
        sessions = conn.execute("SELECT * FROM sessions ORDER BY created_at DESC").fetchall()
        visits = conn.execute(
            """
            SELECT v.*, c.diff_crops_json, c.shadow_pred_json, c.shadow_model_id,
                   c.seq AS capture_seq, s.angle_tag, s.lighting_tag, s.camera_label
            FROM visits v
            LEFT JOIN captures c ON c.id = v.capture_id
            LEFT JOIN sessions s ON s.id = v.session_id
            WHERE v.capture_id IS NOT NULL
              AND v.is_total_entry = 0
              AND v.excluded = 0
              AND v.pairing_suspect = 0
            ORDER BY v.created_at DESC
            """
        ).fetchall()
        discarded_caps = int(
            conn.execute("SELECT COUNT(*) AS n FROM captures WHERE status = 'discarded'").fetchone()["n"]
        )
        unpaired_caps = int(
            conn.execute("SELECT COUNT(*) AS n FROM captures WHERE status = 'ready'").fetchone()["n"]
        )
        suspect_visits = int(
            conn.execute("SELECT COUNT(*) AS n FROM visits WHERE pairing_suspect = 1").fetchone()["n"]
        )

    bed_counts: Counter[tuple[int, int]] = Counter()
    total_darts = 0
    stacked_visits = 0
    bust_visits = 0
    checkout_visits = 0
    shadow_evaluated = 0
    shadow_exact = 0
    misses: list[dict[str, Any]] = []

    for v in visits:
        darts = json.loads(v["darts_json"])
        total_darts += len(darts)
        if v["is_bust"]:
            bust_visits += 1
        if v["is_checkout"]:
            checkout_visits += 1

        segs = [int(d["s"]) for d in darts if int(d.get("m", 0)) > 0]
        if len(segs) >= 2 and len(set(segs)) < len(segs):
            stacked_visits += 1

        for d in darts:
            bed_counts[(int(d["s"]), int(d["m"]))] += 1

        if v["shadow_match"] is not None:
            shadow_evaluated += 1
            if v["shadow_match"]:
                shadow_exact += 1
            elif len(misses) < 16:
                raw_crops = json.loads(v["diff_crops_json"]) if v["diff_crops_json"] else []
                crop_entries = [
                    {"index": idx, "dart_number": idx + 1}
                    for idx, path in enumerate(raw_crops)
                    if path
                ]
                pred = json.loads(v["shadow_pred_json"]) if v["shadow_pred_json"] else []
                misses.append(
                    {
                        "visit_id": v["id"],
                        "capture_id": v["capture_id"],
                        "session_id": v["session_id"],
                        "created_at": v["created_at"],
                        "actual": [bed_key(int(d["s"]), int(d["m"])) for d in darts],
                        "predicted": [bed_key(int(d["s"]), int(d["m"])) for d in pred],
                        "model_id": v["shadow_model_id"] or "cv-baseline",
                        "angle_tag": v["angle_tag"] or "default",
                        "lighting_tag": v["lighting_tag"] or "default",
                        "crops": crop_entries,
                    }
                )

    paired_visits = len(visits)
    coverage = [
        {
            "s": s,
            "m": m,
            "bed": bed_key(s, m),
            "count": bed_counts.get((s, m), 0),
            "target": bed_target,
        }
        for (s, m) in ALL_BEDS
    ]

    covered_beds = sum(1 for c in coverage if c["count"] >= bed_target)
    seen_beds = sum(1 for c in coverage if c["count"] > 0)
    doubles_missing = [c["bed"] for c in coverage if c["m"] == 2 and c["count"] < max(3, bed_target // 3)]
    trebles_missing = [c["bed"] for c in coverage if c["m"] == 3 and c["count"] < max(3, bed_target // 3)]
    singles_missing = [c["bed"] for c in coverage if c["m"] == 1 and c["s"] != 25 and c["count"] < max(5, bed_target // 2)]
    bull_count = bed_counts.get((25, 2), 0) + bed_counts.get((25, 1), 0)

    active_session_ids = {v["session_id"] for v in visits}
    angles = Counter((s["angle_tag"] or "default") for s in sessions if s["id"] in active_session_ids)
    lightings = Counter((s["lighting_tag"] or "default") for s in sessions if s["id"] in active_session_ids)
    cameras = Counter((s["camera_label"] or "Unknown") for s in sessions if s["id"] in active_session_ids)

    suggestions: list[dict[str, Any]] = []
    if paired_visits == 0:
        suggestions.append(
            {
                "id": "first-session",
                "priority": "high",
                "title": "Record your first capture session",
                "detail": "Start a practice drill or solo match, tap Capture in the header, and scan the QR code with your phone.",
                "action_href": "/practice",
                "action_label": "Start practice",
            }
        )
    else:
        if len(singles_missing) >= 6:
            sample = ", ".join(singles_missing[:6])
            suggestions.append(
                {
                    "id": "around-clock",
                    "priority": "high",
                    "title": f"Cover {len(singles_missing)} under-represented numbers",
                    "detail": f"Low samples on {sample}. One round of Around the Clock spreads darts evenly across the whole board.",
                    "action_href": "/practice",
                    "action_label": "Play Around the Clock",
                }
            )
        if len(doubles_missing) >= 4:
            sample = ", ".join(doubles_missing[:6])
            suggestions.append(
                {
                    "id": "doubles-drill",
                    "priority": "high",
                    "title": f"Add more doubles ({len(doubles_missing)} beds low)",
                    "detail": f"Still light on {sample}. Outer ring geometry is critical for checkout accuracy.",
                    "action_href": "/practice",
                    "action_label": "Play Doubles",
                }
            )
        if len(angles) < 2 and paired_visits >= 10:
            suggestions.append(
                {
                    "id": "angle-diversity",
                    "priority": "medium",
                    "title": "Vary your camera mounting angle",
                    "detail": "100% of your data is from 1 angle tag. Move the phone slightly higher or to the opposite side and tag a new angle so the model doesn't overfit one tripod spot.",
                    "action_href": None,
                    "action_label": None,
                }
            )
        if len(lightings) < 2 and paired_visits >= 15:
            suggestions.append(
                {
                    "id": "lighting-diversity",
                    "priority": "medium",
                    "title": "Capture under a second lighting setup",
                    "detail": "Try a session in daylight vs. evening room light / ring light to harden calibration and diff detection.",
                    "action_href": None,
                    "action_label": None,
                }
            )
        if bull_count < 6 and paired_visits >= 10:
            suggestions.append(
                {
                    "id": "bull-samples",
                    "priority": "low",
                    "title": "Throw a few visits at Bull / 25",
                    "detail": f"Only {bull_count} bull/outer-bull darts captured so far.",
                    "action_href": "/practice",
                    "action_label": "Free throw",
                }
            )
        if len(trebles_missing) >= 8 and not suggestions:
            sample = ", ".join(trebles_missing[:6])
            suggestions.append(
                {
                    "id": "treble-coverage",
                    "priority": "low",
                    "title": "Broaden treble coverage",
                    "detail": f"Most trebles are still sparse ({sample}). Target practice or Shanghai helps fill them in.",
                    "action_href": "/practice",
                    "action_label": "Open practice",
                }
            )

    next_milestone = next((m for m in milestones if m > paired_visits), milestones[-1] if milestones else 100)
    prev_milestone = max((m for m in milestones if m <= paired_visits), default=0)

    disk_bytes = _cached_dataset_bytes(data_root)
    free_bytes = shutil.disk_usage(str(data_root if data_root.exists() else Path("/"))).free
    runs = store.list_training_runs(limit=20)

    return {
        "totals": {
            "sessions": len(sessions),
            "active_sessions": len(active_session_ids),
            "paired_visits": paired_visits,
            "total_darts": total_darts,
            "unpaired_captures": unpaired_caps,
            "discarded_captures": discarded_caps,
            "suspect_visits": suspect_visits,
            "stacked_visits": stacked_visits,
            "bust_visits": bust_visits,
            "checkout_visits": checkout_visits,
            "seen_beds": seen_beds,
            "covered_beds": covered_beds,
            "total_beds": len(ALL_BEDS),
        },
        "diversity": {
            "angles": dict(angles),
            "lightings": dict(lightings),
            "cameras": dict(cameras),
        },
        "milestone": {
            "current_visits": paired_visits,
            "prev_milestone": prev_milestone,
            "next_milestone": next_milestone,
            "milestones": milestones,
            "auto_train": bool(settings.get("auto_train_milestones", True)),
            "bed_target": bed_target,
        },
        "shadow": {
            "active_model_id": active_model_id or "cv-baseline",
            "evaluated_visits": shadow_evaluated,
            "exact_visits": shadow_exact,
            "visit_accuracy": round(shadow_exact / shadow_evaluated, 4) if shadow_evaluated else None,
        },
        "coverage": coverage,
        "suggestions": suggestions,
        "training_runs": runs,
        "misses": misses,
        "system": {
            **device_info,
            "dataset_mb": round(disk_bytes / (1024 * 1024), 1),
            "disk_free_gb": round(free_bytes / (1024 * 1024 * 1024), 1),
        },
    }
