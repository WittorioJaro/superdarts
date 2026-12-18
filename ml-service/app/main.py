"""FastAPI homeserver service for Superdarts ML dataset capture, auto-calibration & training."""

from __future__ import annotations

import json
import os
import secrets
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .analytics import compute_dashboard
from .calibration import calibrate_board, rotate_calibration
from .db import Store
from .diff_analyzer import isolate_dart_diff
from .trainer import TrainerManager

MAX_UPLOAD_BYTES = 12 * 1024 * 1024  # 12 MB safety ceiling per uploaded JPEG


def _read_bounded_jpeg(upload: UploadFile) -> tuple[bytes, np.ndarray]:
    raw = upload.file.read(MAX_UPLOAD_BYTES + 1)
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Uploaded image exceeds 12 MB limit.")
    if not raw:
        raise HTTPException(status_code=400, detail="Empty image payload.")
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail="Invalid image payload.")
    return raw, img


def _parse_motion_meta(raw: str | None) -> dict[str, Any] | None:
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="Malformed motion_meta JSON.") from exc
    if not isinstance(parsed, dict):
        raise HTTPException(status_code=400, detail="motion_meta must be a JSON object.")
    return parsed


class CreateSessionBody(BaseModel):
    player_id: str | None = None
    player_name: str | None = None
    game_mode: str | None = None
    angle_tag: str = "default"
    lighting_tag: str = "default"


class RotateBody(BaseModel):
    steps: int = Field(default=2, ge=-10, le=10)


class HeartbeatBody(BaseModel):
    camera_label: str | None = None
    zoom: float | None = None
    active_state: str | None = None


class DartPayload(BaseModel):
    s: int
    m: int


class SubmitVisitBody(BaseModel):
    game_id: str
    turn_index: int
    player_id: str | None = None
    darts: list[DartPayload]
    is_bust: bool = False
    is_checkout: bool = False
    is_total_entry: bool = False
    exclude_from_training: bool = False


class TrainBody(BaseModel):
    epochs: int = Field(default=12, ge=2, le=100)


class SettingsPatchBody(BaseModel):
    auto_train_milestones: bool | None = None
    bed_target: int | None = Field(default=None, ge=1, le=200)
    milestones: list[int] | None = None


def create_app(
    data_dir: Path | None = None,
    api_key: str | None = None,
    allow_no_auth: bool | None = None,
) -> FastAPI:
    root = Path(data_dir or os.environ.get("ML_DATA_DIR", "/data"))
    root.mkdir(parents=True, exist_ok=True)
    configured_key = (api_key if api_key is not None else os.environ.get("ML_API_KEY", "")).strip()
    no_auth_opt_in = (
        allow_no_auth
        if allow_no_auth is not None
        else os.environ.get("ML_ALLOW_NO_AUTH", "").strip().lower() in ("1", "true", "yes")
    )

    if not configured_key and not no_auth_opt_in:
        raise RuntimeError(
            "ML_API_KEY must be set before starting Superdarts ML Service "
            "(or set ML_ALLOW_NO_AUTH=1 explicitly for local-only development)."
        )

    store = Store(root / "superdarts_ml.db")
    trainer = TrainerManager(store, root)

    app = FastAPI(title="Superdarts ML Service", version="0.2.0")
    app.state.store = store
    app.state.trainer = trainer
    app.state.data_root = root

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    def _has_valid_master_key(authorization: str | None, x_api_key: str | None) -> bool:
        if not configured_key:
            return no_auth_opt_in
        presented = x_api_key
        if not presented and authorization and authorization.lower().startswith("bearer "):
            presented = authorization[7:].strip()
        return bool(presented and secrets.compare_digest(presented, configured_key))

    def require_api_key(
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> None:
        if not _has_valid_master_key(authorization, x_api_key):
            raise HTTPException(status_code=401, detail="Invalid or missing ML API key.")

    def require_session_access(
        session_id: str,
        x_capture_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
        require_active: bool = False,
    ) -> dict[str, Any]:
        sess = store.get_session(session_id)
        if not sess:
            raise HTTPException(status_code=404, detail="Capture session not found.")
        if require_active and sess.get("ended_at") is not None:
            raise HTTPException(status_code=410, detail="Capture session has ended.")
        if x_capture_token and store.is_session_token_valid(sess, x_capture_token):
            return sess
        if _has_valid_master_key(authorization, x_api_key):
            return sess
        raise HTTPException(status_code=401, detail="Invalid or expired capture token / API key.")

    def _safe_milestone_trigger() -> str | None:
        try:
            return trainer.maybe_trigger_milestone()
        except RuntimeError:
            return None

    # --- Endpoints (plain `def` so OpenCV/PyTorch/SQLite run in FastAPI's threadpool, not blocking the event loop) ---

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "ok": True,
            "auth_required": bool(configured_key),
            "paired_visits": store.paired_visit_count(),
            "active_model_id": trainer.active_model_id or "cv-baseline",
            **trainer.device_info,
        }

    @app.post("/api/sessions", dependencies=[Depends(require_api_key)])
    def create_session(body: CreateSessionBody) -> dict[str, Any]:
        sess = store.create_session(
            player_id=body.player_id,
            player_name=body.player_name,
            game_mode=body.game_mode,
            angle_tag=body.angle_tag,
            lighting_tag=body.lighting_tag,
        )
        return {
            "id": sess["id"],
            "token": sess["token"],
            "created_at": sess["created_at"],
            "angle_tag": sess["angle_tag"],
            "lighting_tag": sess["lighting_tag"],
        }

    @app.get("/api/sessions/{session_id}")
    def get_session(
        session_id: str,
        x_capture_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> dict[str, Any]:
        require_session_access(session_id, x_capture_token, authorization, x_api_key)
        status = store.get_session_status(session_id)
        if not status:
            raise HTTPException(status_code=404, detail="Session not found.")
        return status

    @app.post("/api/sessions/{session_id}/heartbeat")
    def heartbeat(
        session_id: str,
        body: HeartbeatBody,
        x_capture_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> dict[str, Any]:
        require_session_access(session_id, x_capture_token, authorization, x_api_key, require_active=True)
        store.touch_phone(
            session_id,
            camera_label=body.camera_label,
            zoom=body.zoom,
            active_state=body.active_state,
        )
        status = store.get_session_status(session_id)
        return {"ok": True, "counts": status["counts"] if status else {}, "calibrated": bool(status and status["calibrated"])}

    @app.post("/api/sessions/{session_id}/end", dependencies=[Depends(require_api_key)])
    def end_session(session_id: str) -> dict[str, Any]:
        if not store.get_session(session_id):
            raise HTTPException(status_code=404, detail="Session not found.")
        store.end_session(session_id)
        return {"ok": True}

    @app.post("/api/sessions/{session_id}/calibrate")
    def calibrate(
        session_id: str,
        image: UploadFile = File(...),
        camera_label: str | None = Form(default=None),
        zoom: float | None = Form(default=None),
        x_capture_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> dict[str, Any]:
        require_session_access(session_id, x_capture_token, authorization, x_api_key, require_active=True)
        raw, bgr = _read_bounded_jpeg(image)
        cal = calibrate_board(bgr)

        cal_rel = f"sessions/{session_id}/calibration.jpg"
        cal_abs = root / cal_rel
        cal_abs.parent.mkdir(parents=True, exist_ok=True)
        cal_abs.write_bytes(raw)
        cal["image_path"] = cal_rel

        with store.session_lock(session_id):
            store.save_calibration(session_id, cal)
            store.touch_phone(session_id, camera_label=camera_label, zoom=zoom, active_state="empty")
        return {"ok": True, "calibration": cal}

    @app.post("/api/sessions/{session_id}/calibration/rotate")
    def rotate_cal(
        session_id: str,
        body: RotateBody,
        x_capture_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> dict[str, Any]:
        sess = require_session_access(session_id, x_capture_token, authorization, x_api_key, require_active=True)
        cal = sess.get("calibration")
        if not cal:
            raise HTTPException(status_code=400, detail="Session has no calibration yet.")
        updated = rotate_calibration(cal, body.steps)
        with store.session_lock(session_id):
            store.save_calibration(session_id, updated)
        return {"ok": True, "calibration": updated}

    @app.post("/api/sessions/{session_id}/captures/frame")
    def upload_frame(
        session_id: str,
        kind: str = Form(...),  # "empty_before" | "dart" | "empty_after"
        image: UploadFile = File(...),
        client_capture_id: str | None = Form(default=None),
        dart_index: int | None = Form(default=None),
        motion_meta: str | None = Form(default=None),
        camera_label: str | None = Form(default=None),
        zoom: float | None = Form(default=None),
        x_capture_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> dict[str, Any]:
        sess = require_session_access(session_id, x_capture_token, authorization, x_api_key, require_active=True)
        if kind not in ("empty_before", "dart", "empty_after"):
            raise HTTPException(status_code=400, detail="kind must be empty_before, dart, or empty_after.")
        if dart_index is not None and (dart_index < 1 or dart_index > 3):
            raise HTTPException(status_code=400, detail="dart_index must be between 1 and 3.")

        raw, bgr = _read_bounded_jpeg(image)
        meta = _parse_motion_meta(motion_meta)

        with store.session_lock(session_id):
            # Re-fetch calibration under lock in case it was rotated/updated concurrently.
            latest_sess = store.get_session(session_id) or sess
            cal = latest_sess.get("calibration")
            cap = store.get_or_open_capture(session_id, client_capture_id=client_capture_id)
            cid = cap["id"]
            cap_dir = root / "sessions" / session_id / cid
            cap_dir.mkdir(parents=True, exist_ok=True)

            if kind == "empty_before":
                rel = f"sessions/{session_id}/{cid}/empty_before.jpg"
                (root / rel).write_bytes(raw)
                updated = store.update_capture_frame(cid, empty_before_path=rel, motion_event=meta)
                store.touch_phone(session_id, camera_label=camera_label, zoom=zoom, active_state="empty")
                return {"ok": True, "capture": updated}

            if kind == "dart":
                existing_paths = cap["dart_paths"]
                idx = dart_index if dart_index is not None else len(existing_paths) + 1
                rel = f"sessions/{session_id}/{cid}/dart_{idx}.jpg"
                (root / rel).write_bytes(raw)

                prev_rel = None
                if idx > 1 and len(existing_paths) >= idx - 1 and existing_paths[idx - 2]:
                    prev_rel = existing_paths[idx - 2]
                elif existing_paths and dart_index is None:
                    prev_rel = existing_paths[-1]
                if not prev_rel:
                    prev_rel = cap["empty_before_path"]

                detected = None
                crop_rel = None
                if prev_rel and (root / prev_rel).exists():
                    prev_bgr = cv2.imread(str(root / prev_rel))
                    if prev_bgr is not None:
                        crop_rel = f"sessions/{session_id}/{cid}/diff_{idx}.jpg"
                        detected = isolate_dart_diff(prev_bgr, bgr, cal=cal, crop_out=root / crop_rel)
                        shadow_bed, model_id = trainer.predict_dart_shadow(prev_bgr, bgr, cal, detected.get("uv"))
                        detected["shadow_bed"] = shadow_bed
                        detected["shadow_model_id"] = model_id

                updated = store.update_capture_frame(
                    cid,
                    dart_index=idx,
                    dart_path=rel,
                    diff_crop_path=crop_rel if detected and detected.get("found") else None,
                    detected_dart=detected,
                    motion_event=meta,
                )
                store.touch_phone(session_id, camera_label=camera_label, zoom=zoom, active_state=f"dart_{idx}")
                return {"ok": True, "capture": updated, "detected": detected}

            # kind == "empty_after" -> finalize physical visit (or discard if zero darts were recorded)
            rel = f"sessions/{session_id}/{cid}/empty_after.jpg"
            (root / rel).write_bytes(raw)
            shadow_preds = [
                d["shadow_bed"] for d in cap["detected_darts"] if isinstance(d, dict) and d.get("shadow_bed")
            ]
            shadow_model_id = next(
                (d.get("shadow_model_id") for d in cap["detected_darts"] if isinstance(d, dict) and d.get("shadow_model_id")),
                trainer.active_model_id or "cv-baseline",
            )
            updated = store.update_capture_frame(
                cid,
                empty_after_path=rel,
                motion_event=meta,
                finalize=True,
                discard_if_empty=True,
                shadow_pred=shadow_preds if shadow_preds else None,
                shadow_model_id=shadow_model_id,
            )
            store.touch_phone(session_id, camera_label=camera_label, zoom=zoom, active_state="empty")

        milestone_run = _safe_milestone_trigger()
        return {"ok": True, "capture": updated, "milestone_run_id": milestone_run}

    @app.post("/api/sessions/{session_id}/captures/discard-last")
    def discard_last(
        session_id: str,
        x_capture_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> dict[str, Any]:
        require_session_access(session_id, x_capture_token, authorization, x_api_key)
        with store.session_lock(session_id):
            discarded = store.discard_last_capture(session_id)
        return {"ok": True, "discarded": discarded}

    @app.post("/api/sessions/{session_id}/visits", dependencies=[Depends(require_api_key)])
    def submit_visit(session_id: str, body: SubmitVisitBody) -> dict[str, Any]:
        if not store.get_session(session_id):
            raise HTTPException(status_code=404, detail="Session not found.")
        with store.session_lock(session_id):
            visit = store.submit_visit(
                session_id=session_id,
                game_id=body.game_id,
                turn_index=body.turn_index,
                darts=[d.model_dump() for d in body.darts],
                player_id=body.player_id,
                is_bust=body.is_bust,
                is_checkout=body.is_checkout,
                is_total_entry=body.is_total_entry,
                exclude_from_training=body.exclude_from_training,
            )
        milestone_run = _safe_milestone_trigger()
        return {"ok": True, "visit": visit, "milestone_run_id": milestone_run}

    @app.delete("/api/sessions/{session_id}/visits/{game_id}/{turn_index}", dependencies=[Depends(require_api_key)])
    def delete_visit(session_id: str, game_id: str, turn_index: int) -> dict[str, Any]:
        if not store.get_session(session_id):
            raise HTTPException(status_code=404, detail="Session not found.")
        with store.session_lock(session_id):
            removed = store.delete_visit(session_id, game_id, turn_index)
        return {"ok": True, "removed": removed}

    @app.get("/api/dashboard", dependencies=[Depends(require_api_key)])
    def dashboard() -> dict[str, Any]:
        return compute_dashboard(store, root, trainer.device_info, trainer.active_model_id)

    @app.get("/api/captures/{capture_id}/crop/{index}", dependencies=[Depends(require_api_key)])
    def capture_crop(capture_id: str, index: int) -> FileResponse:
        cap = store.get_capture(capture_id)
        if not cap:
            raise HTTPException(status_code=404, detail="Capture not found.")
        crops = cap["diff_crops"]
        if index < 0 or index >= len(crops) or not crops[index]:
            raise HTTPException(status_code=404, detail="Crop index out of range.")
        path = (root / crops[index]).resolve()
        if not str(path).startswith(str(root.resolve())) or not path.exists():
            raise HTTPException(status_code=404, detail="Crop file not found.")
        return FileResponse(str(path), media_type="image/jpeg")

    @app.post("/api/training/start", dependencies=[Depends(require_api_key)])
    def start_training(body: TrainBody | None = None) -> dict[str, Any]:
        epochs = body.epochs if body else 12
        try:
            run_id = trainer.start_training(trigger="manual", epochs=epochs)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"ok": True, "run_id": run_id}

    @app.get("/api/training/runs", dependencies=[Depends(require_api_key)])
    def list_runs() -> dict[str, Any]:
        return {"runs": store.list_training_runs(limit=25)}

    @app.patch("/api/settings", dependencies=[Depends(require_api_key)])
    def patch_settings(body: SettingsPatchBody) -> dict[str, Any]:
        patch: dict[str, Any] = {}
        if body.auto_train_milestones is not None:
            patch["auto_train_milestones"] = body.auto_train_milestones
        if body.bed_target is not None:
            patch["bed_target"] = body.bed_target
        if body.milestones is not None:
            cleaned = sorted({int(m) for m in body.milestones if int(m) > 0})
            if cleaned:
                patch["milestones"] = cleaned
        return {"ok": True, "settings": store.update_settings(patch)}

    return app


def _create_default_app() -> FastAPI:
    # Allow importing `app.main` in unit tests without ML_API_KEY set in env;
    # production container sets ML_API_KEY via docker-compose.yml (required).
    if "ML_API_KEY" not in os.environ and "ML_ALLOW_NO_AUTH" not in os.environ and "PYTEST_CURRENT_TEST" in os.environ:
        return create_app(allow_no_auth=True)
    return create_app()


app = _create_default_app()
