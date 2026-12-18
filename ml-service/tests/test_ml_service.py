"""Unit and integration tests for the Superdarts homeserver ML service."""

from __future__ import annotations

import math
import time
from pathlib import Path

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.board import BOARD_ORDER, RINGS, bed_center_uv, canonical_to_bed, multiset_match, unscramble_visit
from app.calibration import calibrate_board, pixel_to_canonical, rotate_calibration
from app.diff_analyzer import isolate_dart_diff
from app.main import create_app


def render_synthetic_board(w: int = 640, h: int = 480, cx: int = 320, cy: int = 240, r: int = 165) -> np.ndarray:
    """Draw a clean synthetic regulation dartboard for deterministic CV testing."""
    img = np.full((h, w, 3), (25, 30, 28), dtype=np.uint8)
    # Dark outer surround
    cv2.circle(img, (cx, cy), int(r * 1.18), (18, 22, 20), -1)

    for idx, _ in enumerate(BOARD_ORDER):
        even = idx % 2 == 0
        # OpenCV uses BGR
        ring_col = (45, 45, 220) if even else (80, 175, 45)
        field_col = (24, 28, 26) if even else (220, 232, 238)
        a0 = idx * 18.0 - 9.0 - 90.0
        a1 = idx * 18.0 + 9.0 - 90.0

        def wedge(r_in: float, r_out: float, color: tuple[int, int, int]) -> None:
            pts = []
            for a in np.linspace(a0, a1, 10):
                rad = math.radians(a)
                pts.append([int(round(cx + r_out * r * math.cos(rad))), int(round(cy + r_out * r * math.sin(rad)))])
            for a in np.linspace(a1, a0, 10):
                rad = math.radians(a)
                pts.append([int(round(cx + r_in * r * math.cos(rad))), int(round(cy + r_in * r * math.sin(rad)))])
            cv2.fillPoly(img, [np.array(pts, dtype=np.int32)], color)

        wedge(RINGS["outer_bull"], RINGS["treble_in"], field_col)
        wedge(RINGS["treble_in"], RINGS["treble_out"], ring_col)
        wedge(RINGS["treble_out"], RINGS["double_in"], field_col)
        wedge(RINGS["double_in"], RINGS["double_out"], ring_col)

    cv2.circle(img, (cx, cy), int(round(RINGS["outer_bull"] * r)), (80, 175, 45), -1)
    cv2.circle(img, (cx, cy), int(round(RINGS["bull"] * r)), (45, 45, 220), -1)
    return img


def draw_synthetic_dart(board: np.ndarray, tip_x: int, tip_y: int) -> np.ndarray:
    """Overlay a synthetic dart with a thin tip entering at (tip_x, tip_y) and wider flight up-right."""
    out = board.copy()
    flight_x, flight_y = tip_x + 42, tip_y - 38
    # Thin metal point & shaft
    cv2.line(out, (tip_x, tip_y), (flight_x, flight_y), (210, 215, 225), 3)
    # Wide bright flight at the far end so tip-end vs flight-end width heuristic is realistic
    pts = np.array(
        [
            [flight_x - 8, flight_y - 8],
            [flight_x + 16, flight_y - 22],
            [flight_x + 24, flight_y - 2],
            [flight_x + 6, flight_y + 10],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(out, [pts], (40, 210, 245))
    return out


def encode_jpg(img: np.ndarray) -> bytes:
    ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
    assert ok
    return buf.tobytes()


def test_board_geometry_and_unscrambling() -> None:
    assert canonical_to_bed(0.0, 0.0) == {"s": 25, "m": 2}
    assert canonical_to_bed(0.0, -0.06) == {"s": 25, "m": 1}
    assert canonical_to_bed(0.0, -0.606) == {"s": 20, "m": 3}  # T20
    assert canonical_to_bed(0.0, -0.975) == {"s": 20, "m": 2}  # D20
    assert canonical_to_bed(1.15, 0.0) == {"s": 0, "m": 0}  # Miss

    assert multiset_match([{"s": 20, "m": 3}, {"s": 5, "m": 1}], [{"s": 5, "m": 1}, {"s": 20, "m": 3}])
    assert not multiset_match([{"s": 20, "m": 3}], [{"s": 20, "m": 1}])

    # Darts physically landed in order: S5, T20, D16; user tapped in random order: D16, S5, T20.
    uvs = [bed_center_uv(5, 1), bed_center_uv(20, 3), bed_center_uv(16, 2)]
    manual = [{"s": 16, "m": 2}, {"s": 5, "m": 1}, {"s": 20, "m": 3}]
    matched = unscramble_visit(uvs, manual)
    assert [m["bed"] for m in matched] == ["S5", "T20", "D16"]
    assert all(not m["ambiguous"] for m in matched)

    # 2 physical dart frames + [S20, Miss, S5] -> drops Miss instead of dropping S5!
    uvs2 = [bed_center_uv(20, 1), bed_center_uv(5, 1)]
    matched2 = unscramble_visit(uvs2, [{"s": 20, "m": 1}, {"s": 0, "m": 0}, {"s": 5, "m": 1}])
    assert [m["bed"] for m in matched2] == ["S20", "S5"]


def test_auto_calibration_and_diff_isolation(tmp_path: Path) -> None:
    empty = render_synthetic_board()
    cal = calibrate_board(empty)
    assert cal["method"] == "opencv_auto"
    assert cal["confidence"] > 0.65

    # Bull should project very close to canonical (0, 0)
    bull_uv = pixel_to_canonical(320, 240, cal)
    assert bull_uv is not None
    assert math.hypot(bull_uv[0], bull_uv[1]) < 0.06

    # Rotate calibration by +1 sector (18 deg) and verify board_rotation updated
    rot = rotate_calibration(cal, 1)
    assert rot["ellipse"]["board_rotation"] != cal["ellipse"]["board_rotation"]

    # Draw a dart entering T20 (top treble) and verify diff isolation locates it in 20
    t20_y = int(round(240 - 0.5 * (RINGS["treble_in"] + RINGS["treble_out"]) * 165))
    with_dart = draw_synthetic_dart(empty, 320, t20_y)
    crop_path = tmp_path / "crop.jpg"
    res = isolate_dart_diff(empty, with_dart, cal=cal, crop_out=crop_path)
    assert res["found"] is True
    assert res["pred_bed"] is not None
    assert res["pred_bed"]["s"] == 20
    assert crop_path.exists()


def test_end_to_end_pairing_undo_dashboard_and_training(tmp_path: Path) -> None:
    api_key = "test-secret-key"
    app = create_app(data_dir=tmp_path, api_key=api_key)
    client = TestClient(app)
    admin_hdr = {"X-API-Key": api_key}

    # Health is public and reports device info
    h = client.get("/health")
    assert h.status_code == 200
    assert h.json()["auth_required"] is True

    # Dashboard requires API key
    assert client.get("/api/dashboard").status_code == 401

    # Create session #1
    s1_resp = client.post(
        "/api/sessions",
        headers=admin_hdr,
        json={"player_id": "p1", "player_name": "Wiktor", "game_mode": "x01", "angle_tag": "front", "lighting_tag": "day"},
    )
    assert s1_resp.status_code == 200
    s1 = s1_resp.json()
    phone_hdr = {"X-Capture-Token": s1["token"]}

    empty = render_synthetic_board()
    empty_jpg = encode_jpg(empty)

    # Calibrate with phone capture token (no master API key needed on phone!)
    cal_resp = client.post(
        f"/api/sessions/{s1['id']}/calibrate",
        headers=phone_hdr,
        files={"image": ("empty.jpg", empty_jpg, "image/jpeg")},
        data={"camera_label": "Back Telephoto", "zoom": "2.0"},
    )
    assert cal_resp.status_code == 200
    assert cal_resp.json()["calibration"]["method"] == "opencv_auto"

    # Build 2 synthetic dart frames
    t20_y = int(round(240 - 0.606 * 165))
    d1_img = draw_synthetic_dart(empty, 320, t20_y)
    d2_img = draw_synthetic_dart(d1_img, 320 + 80, 240)  # around 6 / 13

    # --- Workflow A: Pull-then-score ---
    client.post(f"/api/sessions/{s1['id']}/captures/frame", headers=phone_hdr, data={"kind": "empty_before"}, files={"image": ("e0.jpg", empty_jpg, "image/jpeg")})
    client.post(f"/api/sessions/{s1['id']}/captures/frame", headers=phone_hdr, data={"kind": "dart"}, files={"image": ("d1.jpg", encode_jpg(d1_img), "image/jpeg")})
    client.post(f"/api/sessions/{s1['id']}/captures/frame", headers=phone_hdr, data={"kind": "dart"}, files={"image": ("d2.jpg", encode_jpg(d2_img), "image/jpeg")})
    client.post(f"/api/sessions/{s1['id']}/captures/frame", headers=phone_hdr, data={"kind": "empty_after"}, files={"image": ("e1.jpg", empty_jpg, "image/jpeg")})

    v1 = client.post(
        f"/api/sessions/{s1['id']}/visits",
        headers=admin_hdr,
        json={"game_id": "g1", "turn_index": 0, "darts": [{"s": 6, "m": 1}, {"s": 20, "m": 3}]},
    )
    assert v1.status_code == 200
    assert v1.json()["visit"]["capture_id"] is not None

    # --- Workflow B: Score-then-pull (visit arrives BEFORE empty_after!) ---
    client.post(f"/api/sessions/{s1['id']}/captures/frame", headers=phone_hdr, data={"kind": "empty_before"}, files={"image": ("e0.jpg", empty_jpg, "image/jpeg")})
    client.post(f"/api/sessions/{s1['id']}/captures/frame", headers=phone_hdr, data={"kind": "dart"}, files={"image": ("d1.jpg", encode_jpg(d1_img), "image/jpeg")})
    client.post(f"/api/sessions/{s1['id']}/captures/frame", headers=phone_hdr, data={"kind": "dart"}, files={"image": ("d2.jpg", encode_jpg(d2_img), "image/jpeg")})
    v2 = client.post(
        f"/api/sessions/{s1['id']}/visits",
        headers=admin_hdr,
        json={"game_id": "g1", "turn_index": 1, "darts": [{"s": 20, "m": 3}, {"s": 6, "m": 1}]},
    )
    assert v2.status_code == 200
    # Not paired yet until darts are pulled
    assert v2.json()["visit"]["capture_id"] is None

    # Now pull darts out -> pairs automatically!
    fin = client.post(
        f"/api/sessions/{s1['id']}/captures/frame",
        headers=phone_hdr,
        data={"kind": "empty_after"},
        files={"image": ("e1.jpg", empty_jpg, "image/jpeg")},
    )
    assert fin.status_code == 200
    assert fin.json()["capture"]["status"] == "paired"

    # --- Undo reconciliation ---
    del_resp = client.delete(f"/api/sessions/{s1['id']}/visits/g1/1", headers=admin_hdr)
    assert del_resp.status_code == 200
    assert del_resp.json()["removed"] is True
    sess_status = client.get(f"/api/sessions/{s1['id']}", headers=admin_hdr).json()
    assert sess_status["counts"]["paired"] == 1
    assert sess_status["counts"]["awaiting_label"] == 1

    # Re-submit turn 1 with corrected darts and add a 3rd visit so we have >= 6 dart samples across 2 sessions
    client.post(
        f"/api/sessions/{s1['id']}/visits",
        headers=admin_hdr,
        json={"game_id": "g1", "turn_index": 1, "darts": [{"s": 20, "m": 3}, {"s": 13, "m": 1}]},
    )

    s2 = client.post(
        "/api/sessions",
        headers=admin_hdr,
        json={"player_id": "p1", "angle_tag": "side-left", "lighting_tag": "ring"},
    ).json()
    p2_hdr = {"X-Capture-Token": s2["token"]}
    client.post(f"/api/sessions/{s2['id']}/calibrate", headers=p2_hdr, files={"image": ("e.jpg", empty_jpg, "image/jpeg")})
    for ti in range(2):
        client.post(f"/api/sessions/{s2['id']}/captures/frame", headers=p2_hdr, data={"kind": "empty_before"}, files={"image": ("e0.jpg", empty_jpg, "image/jpeg")})
        client.post(f"/api/sessions/{s2['id']}/captures/frame", headers=p2_hdr, data={"kind": "dart"}, files={"image": ("d1.jpg", encode_jpg(d1_img), "image/jpeg")})
        client.post(f"/api/sessions/{s2['id']}/captures/frame", headers=p2_hdr, data={"kind": "dart"}, files={"image": ("d2.jpg", encode_jpg(d2_img), "image/jpeg")})
        client.post(f"/api/sessions/{s2['id']}/captures/frame", headers=p2_hdr, data={"kind": "empty_after"}, files={"image": ("e1.jpg", empty_jpg, "image/jpeg")})
        client.post(
            f"/api/sessions/{s2['id']}/visits",
            headers=admin_hdr,
            json={"game_id": "g2", "turn_index": ti, "darts": [{"s": 20, "m": 3}, {"s": 6, "m": 1}]},
        )

    dash = client.get("/api/dashboard", headers=admin_hdr).json()
    assert dash["totals"]["paired_visits"] == 4
    assert dash["totals"]["total_darts"] == 8
    assert len(dash["diversity"]["angles"]) == 2
    assert len(dash["suggestions"]) >= 1

    # Trigger a quick 2-epoch training run and verify it completes cleanly if torch is installed
    tr = client.post("/api/training/start", headers=admin_hdr, json={"epochs": 2})
    assert tr.status_code == 200
    run_id = tr.json()["run_id"]
    deadline = time.time() + 30.0
    final_run = None
    while time.time() < deadline:
        runs = client.get("/api/training/runs", headers=admin_hdr).json()["runs"]
        final_run = next((r for r in runs if r["id"] == run_id), None)
        if final_run and final_run["status"] in ("completed", "failed"):
            break
        time.sleep(0.2)
    assert final_run is not None
    if app.state.trainer.device_info["torch"]:
        assert final_run["status"] == "completed", final_run.get("error")
        assert final_run["metrics"]["split_mode"] == "session_holdout"
        assert final_run["tip_error_mm"] is not None


def test_security_and_robustness_guards(tmp_path: Path) -> None:
    # Fails closed if ML_API_KEY is empty and allow_no_auth is not set
    with pytest.raises(RuntimeError, match="ML_API_KEY must be set"):
        create_app(data_dir=tmp_path / "failclosed", api_key="", allow_no_auth=False)

    api_key = "strong-key"
    app = create_app(data_dir=tmp_path / "live", api_key=api_key)
    client = TestClient(app)
    hdr = {"X-API-Key": api_key}

    sess = client.post("/api/sessions", headers=hdr, json={"player_id": "me"}).json()
    ph = {"X-Capture-Token": sess["token"]}
    empty = render_synthetic_board()
    empty_jpg = encode_jpg(empty)
    d1_img = draw_synthetic_dart(empty, 320, int(round(240 - 0.606 * 165)))

    client.post(f"/api/sessions/{sess['id']}/calibrate", headers=ph, files={"image": ("e.jpg", empty_jpg, "image/jpeg")})

    # Malformed motion_meta returns 400 (not 500)
    bad_meta = client.post(
        f"/api/sessions/{sess['id']}/captures/frame",
        headers=ph,
        data={"kind": "empty_before", "motion_meta": "{broken"},
        files={"image": ("e.jpg", empty_jpg, "image/jpeg")},
    )
    assert bad_meta.status_code == 400

    # Zero-dart empty_after discards capture cleanly instead of leaving it recording
    z_res = client.post(
        f"/api/sessions/{sess['id']}/captures/frame",
        headers=ph,
        data={"kind": "empty_after", "client_capture_id": "cap-empty"},
        files={"image": ("e.jpg", empty_jpg, "image/jpeg")},
    )
    assert z_res.status_code == 200
    assert z_res.json()["capture"]["status"] == "discarded"

    # Opponent excluded visit consumes physical capture without polluting dashboard or shifting next visit
    for cid in ("cap-opp", "cap-mine"):
        client.post(f"/api/sessions/{sess['id']}/captures/frame", headers=ph, data={"kind": "empty_before", "client_capture_id": cid}, files={"image": ("e.jpg", empty_jpg, "image/jpeg")})
        # Duplicate retry with same client_capture_id + dart_index is idempotent (still 1 dart!)
        for _ in range(2):
            client.post(f"/api/sessions/{sess['id']}/captures/frame", headers=ph, data={"kind": "dart", "client_capture_id": cid, "dart_index": "1"}, files={"image": ("d1.jpg", encode_jpg(d1_img), "image/jpeg")})
        client.post(f"/api/sessions/{sess['id']}/captures/frame", headers=ph, data={"kind": "empty_after", "client_capture_id": cid}, files={"image": ("e.jpg", empty_jpg, "image/jpeg")})

    # All-miss visit does NOT steal cap-opp
    all_miss = client.post(
        f"/api/sessions/{sess['id']}/visits",
        headers=hdr,
        json={"game_id": "g1", "turn_index": 0, "darts": [{"s": 0, "m": 0}, {"s": 0, "m": 0}]},
    ).json()["visit"]
    assert all_miss["capture_id"] is None

    # Opponent visit (excluded) consumes cap-opp
    opp = client.post(
        f"/api/sessions/{sess['id']}/visits",
        headers=hdr,
        json={"game_id": "g1", "turn_index": 1, "darts": [{"s": 5, "m": 1}], "exclude_from_training": True},
    ).json()["visit"]
    assert opp["capture_id"] is not None
    assert opp["excluded"] is True

    # My visit gets cap-mine (not shifted onto cap-opp!)
    mine = client.post(
        f"/api/sessions/{sess['id']}/visits",
        headers=hdr,
        json={"game_id": "g1", "turn_index": 2, "darts": [{"s": 20, "m": 3}]},
    ).json()["visit"]
    assert mine["capture_id"] is not None
    assert mine["capture_id"] != opp["capture_id"]

    # Dashboard counts ONLY my non-excluded visit
    dash = client.get("/api/dashboard", headers=hdr).json()
    assert dash["totals"]["paired_visits"] == 1

    # Query-string ?key= is rejected on crop endpoint; X-API-Key header succeeds
    cap_id = mine["capture_id"]
    assert client.get(f"/api/captures/{cap_id}/crop/0?key={api_key}").status_code == 401
    assert client.get(f"/api/captures/{cap_id}/crop/0", headers=hdr).status_code == 200

    # Discard-last also works on an already-paired capture and marks its visit excluded
    disc = client.post(f"/api/sessions/{sess['id']}/captures/discard-last", headers=hdr)
    assert disc.status_code == 200
    assert disc.json()["discarded"]["id"] == cap_id
    dash_after = client.get("/api/dashboard", headers=hdr).json()
    assert dash_after["totals"]["paired_visits"] == 0

    # Ended session rejects new frame uploads
    client.post(f"/api/sessions/{sess['id']}/end", headers=hdr)
    ended = client.post(
        f"/api/sessions/{sess['id']}/captures/frame",
        headers=ph,
        data={"kind": "empty_before"},
        files={"image": ("e.jpg", empty_jpg, "image/jpeg")},
    )
    assert ended.status_code == 410
