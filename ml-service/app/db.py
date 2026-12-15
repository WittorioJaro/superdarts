"""SQLite storage and FIFO visit pairing for Superdarts ML capture & training."""

from __future__ import annotations

import json
import secrets
import sqlite3
import time
from pathlib import Path
from typing import Any

from .board import multiset_match, normalize_dart, unscramble_visit

DEFAULT_MILESTONES = [25, 100, 250, 500, 1000, 2000]
DEFAULT_BED_TARGET = 15


def now_ms() -> int:
    return int(time.time() * 1000)


class Store:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    token TEXT NOT NULL UNIQUE,
                    created_at INTEGER NOT NULL,
                    ended_at INTEGER,
                    player_id TEXT,
                    player_name TEXT,
                    game_mode TEXT,
                    camera_label TEXT,
                    zoom REAL DEFAULT 1.0,
                    angle_tag TEXT DEFAULT 'default',
                    lighting_tag TEXT DEFAULT 'default',
                    calibration_json TEXT,
                    phone_seen_at INTEGER,
                    active_state TEXT DEFAULT 'waiting'
                );

                CREATE TABLE IF NOT EXISTS captures (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    seq INTEGER NOT NULL,
                    created_at INTEGER NOT NULL,
                    completed_at INTEGER,
                    status TEXT NOT NULL DEFAULT 'recording',
                    empty_before_path TEXT,
                    dart_paths_json TEXT NOT NULL DEFAULT '[]',
                    empty_after_path TEXT,
                    diff_crops_json TEXT NOT NULL DEFAULT '[]',
                    detected_darts_json TEXT NOT NULL DEFAULT '[]',
                    motion_events_json TEXT NOT NULL DEFAULT '[]',
                    shadow_pred_json TEXT,
                    shadow_model_id TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_captures_session_seq ON captures(session_id, seq);

                CREATE TABLE IF NOT EXISTS visits (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    capture_id TEXT REFERENCES captures(id) ON DELETE SET NULL,
                    game_id TEXT NOT NULL,
                    turn_index INTEGER NOT NULL,
                    player_id TEXT,
                    darts_json TEXT NOT NULL,
                    dart_count INTEGER NOT NULL,
                    is_bust INTEGER NOT NULL DEFAULT 0,
                    is_checkout INTEGER NOT NULL DEFAULT 0,
                    is_total_entry INTEGER NOT NULL DEFAULT 0,
                    unscrambled_json TEXT,
                    shadow_match INTEGER,
                    created_at INTEGER NOT NULL,
                    UNIQUE(session_id, game_id, turn_index)
                );

                CREATE INDEX IF NOT EXISTS idx_visits_session ON visits(session_id, created_at);
                CREATE INDEX IF NOT EXISTS idx_visits_capture ON visits(capture_id);

                CREATE TABLE IF NOT EXISTS training_runs (
                    id TEXT PRIMARY KEY,
                    created_at INTEGER NOT NULL,
                    finished_at INTEGER,
                    status TEXT NOT NULL,
                    trigger TEXT NOT NULL,
                    milestone_visits INTEGER,
                    device TEXT,
                    train_sessions INTEGER DEFAULT 0,
                    val_sessions INTEGER DEFAULT 0,
                    train_samples INTEGER DEFAULT 0,
                    val_samples INTEGER DEFAULT 0,
                    epochs INTEGER DEFAULT 0,
                    current_epoch INTEGER DEFAULT 0,
                    train_loss REAL,
                    val_loss REAL,
                    tip_error_mm REAL,
                    dart_accuracy REAL,
                    visit_accuracy REAL,
                    model_path TEXT,
                    error TEXT,
                    metrics_json TEXT
                );

                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """
            )
            defaults = {
                "auto_train_milestones": json.dumps(True),
                "milestones": json.dumps(DEFAULT_MILESTONES),
                "bed_target": json.dumps(DEFAULT_BED_TARGET),
                "active_model_id": json.dumps(None),
                "last_milestone_triggered": json.dumps(0),
            }
            for k, v in defaults.items():
                conn.execute("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, v))

    # --- Settings ---

    def get_settings(self) -> dict[str, Any]:
        with self._connect() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
        out: dict[str, Any] = {}
        for r in rows:
            out[r["key"]] = json.loads(r["value"])
        return out

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        allowed = {"auto_train_milestones", "milestones", "bed_target", "active_model_id", "last_milestone_triggered"}
        with self._connect() as conn:
            for k, v in patch.items():
                if k in allowed:
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        (k, json.dumps(v)),
                    )
        return self.get_settings()

    # --- Sessions ---

    def create_session(
        self,
        player_id: str | None = None,
        player_name: str | None = None,
        game_mode: str | None = None,
        angle_tag: str = "default",
        lighting_tag: str = "default",
    ) -> dict[str, Any]:
        sid = secrets.token_hex(8)
        token = secrets.token_urlsafe(24)
        ts = now_ms()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO sessions (id, token, created_at, player_id, player_name, game_mode, angle_tag, lighting_tag)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (sid, token, ts, player_id, player_name, game_mode, angle_tag or "default", lighting_tag or "default"),
            )
        return self.get_session(sid)  # type: ignore[return-value]

    def get_session(self, session_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                return None
            return self._row_to_session(row)

    def verify_session_token(self, session_id: str, token: str | None) -> dict[str, Any] | None:
        if not token:
            return None
        sess = self.get_session(session_id)
        if not sess or not secrets.compare_digest(sess["token"], token):
            return None
        return sess

    def touch_phone(
        self,
        session_id: str,
        camera_label: str | None = None,
        zoom: float | None = None,
        active_state: str | None = None,
    ) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE sessions
                SET phone_seen_at = ?,
                    camera_label = COALESCE(?, camera_label),
                    zoom = COALESCE(?, zoom),
                    active_state = COALESCE(?, active_state)
                WHERE id = ?
                """,
                (now_ms(), camera_label, zoom, active_state, session_id),
            )

    def save_calibration(self, session_id: str, cal: dict[str, Any]) -> None:
        with self._connect() as conn:
            conn.execute(
                "UPDATE sessions SET calibration_json = ?, phone_seen_at = ? WHERE id = ?",
                (json.dumps(cal), now_ms(), session_id),
            )

    def end_session(self, session_id: str) -> None:
        with self._connect() as conn:
            conn.execute("UPDATE sessions SET ended_at = ?, active_state = 'ended' WHERE id = ?", (now_ms(), session_id))

    def get_session_status(self, session_id: str) -> dict[str, Any] | None:
        sess = self.get_session(session_id)
        if not sess:
            return None
        with self._connect() as conn:
            caps = conn.execute(
                "SELECT id, seq, status, dart_paths_json, detected_darts_json, shadow_pred_json, created_at, completed_at "
                "FROM captures WHERE session_id = ? ORDER BY seq DESC LIMIT 10",
                (session_id,),
            ).fetchall()
            counts = conn.execute(
                """
                SELECT
                    SUM(CASE WHEN status = 'paired' THEN 1 ELSE 0 END) AS paired,
                    SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS awaiting_label,
                    SUM(CASE WHEN status = 'recording' THEN 1 ELSE 0 END) AS recording,
                    SUM(CASE WHEN status = 'discarded' THEN 1 ELSE 0 END) AS discarded
                FROM captures WHERE session_id = ?
                """,
                (session_id,),
            ).fetchone()
            unpaired_visits = conn.execute(
                "SELECT COUNT(*) AS n FROM visits WHERE session_id = ? AND capture_id IS NULL",
                (session_id,),
            ).fetchone()["n"]
            shadow_stats = conn.execute(
                """
                SELECT COUNT(*) AS total, SUM(CASE WHEN shadow_match = 1 THEN 1 ELSE 0 END) AS exact
                FROM visits WHERE session_id = ? AND shadow_match IS NOT NULL
                """,
                (session_id,),
            ).fetchone()

        phone_connected = bool(sess["phone_seen_at"] and (now_ms() - sess["phone_seen_at"]) < 25_000)
        cal = sess["calibration"]
        return {
            "id": sess["id"],
            "created_at": sess["created_at"],
            "ended_at": sess["ended_at"],
            "player_id": sess["player_id"],
            "player_name": sess["player_name"],
            "game_mode": sess["game_mode"],
            "angle_tag": sess["angle_tag"],
            "lighting_tag": sess["lighting_tag"],
            "camera_label": sess["camera_label"],
            "zoom": sess["zoom"],
            "active_state": sess["active_state"],
            "phone_connected": phone_connected,
            "calibrated": cal is not None,
            "calibration": cal,
            "counts": {
                "paired": int(counts["paired"] or 0),
                "awaiting_label": int(counts["awaiting_label"] or 0),
                "recording": int(counts["recording"] or 0),
                "discarded": int(counts["discarded"] or 0),
                "awaiting_capture": int(unpaired_visits or 0),
            },
            "shadow": {
                "evaluated": int(shadow_stats["total"] or 0),
                "exact": int(shadow_stats["exact"] or 0),
            },
            "recent_captures": [
                {
                    "id": c["id"],
                    "seq": c["seq"],
                    "status": c["status"],
                    "dart_count": len(json.loads(c["dart_paths_json"])),
                    "shadow_pred": json.loads(c["shadow_pred_json"]) if c["shadow_pred_json"] else None,
                    "created_at": c["created_at"],
                    "completed_at": c["completed_at"],
                }
                for c in caps
            ],
        }

    # --- Captures & FIFO Visit Pairing ---

    def get_or_open_recording_capture(self, session_id: str) -> dict[str, Any]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM captures WHERE session_id = ? AND status = 'recording' ORDER BY seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            if row:
                return self._row_to_capture(row)

            last_seq = conn.execute(
                "SELECT COALESCE(MAX(seq), 0) AS s FROM captures WHERE session_id = ?",
                (session_id,),
            ).fetchone()["s"]
            cid = secrets.token_hex(8)
            conn.execute(
                "INSERT INTO captures (id, session_id, seq, created_at, status) VALUES (?, ?, ?, ?, 'recording')",
                (cid, session_id, int(last_seq) + 1, now_ms()),
            )
            row = conn.execute("SELECT * FROM captures WHERE id = ?", (cid,)).fetchone()
            return self._row_to_capture(row)

    def get_capture(self, capture_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM captures WHERE id = ?", (capture_id,)).fetchone()
            return self._row_to_capture(row) if row else None

    def update_capture_frame(
        self,
        capture_id: str,
        *,
        empty_before_path: str | None = None,
        dart_path: str | None = None,
        diff_crop_path: str | None = None,
        detected_dart: dict[str, Any] | None = None,
        empty_after_path: str | None = None,
        motion_event: dict[str, Any] | None = None,
        finalize: bool = False,
        shadow_pred: list[dict[str, int]] | None = None,
        shadow_model_id: str | None = None,
    ) -> dict[str, Any]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM captures WHERE id = ?", (capture_id,)).fetchone()
            if not row:
                raise ValueError(f"Capture {capture_id} not found")
            dart_paths = json.loads(row["dart_paths_json"])
            diff_crops = json.loads(row["diff_crops_json"])
            detected_darts = json.loads(row["detected_darts_json"])
            motion_events = json.loads(row["motion_events_json"])

            if dart_path is not None:
                dart_paths.append(dart_path)
            if diff_crop_path is not None:
                diff_crops.append(diff_crop_path)
            if detected_dart is not None:
                detected_darts.append(detected_dart)
            if motion_event is not None:
                motion_events.append(motion_event)

            next_status = row["status"]
            completed_at = row["completed_at"]
            if finalize and next_status == "recording":
                next_status = "ready"
                completed_at = now_ms()

            conn.execute(
                """
                UPDATE captures
                SET empty_before_path = COALESCE(?, empty_before_path),
                    empty_after_path = COALESCE(?, empty_after_path),
                    dart_paths_json = ?,
                    diff_crops_json = ?,
                    detected_darts_json = ?,
                    motion_events_json = ?,
                    status = ?,
                    completed_at = ?,
                    shadow_pred_json = COALESCE(?, shadow_pred_json),
                    shadow_model_id = COALESCE(?, shadow_model_id)
                WHERE id = ?
                """,
                (
                    empty_before_path,
                    empty_after_path,
                    json.dumps(dart_paths),
                    json.dumps(diff_crops),
                    json.dumps(detected_darts),
                    json.dumps(motion_events),
                    next_status,
                    completed_at,
                    json.dumps(shadow_pred) if shadow_pred is not None else None,
                    shadow_model_id,
                    capture_id,
                ),
            )
            session_id = row["session_id"]

        if finalize:
            self.reconcile_pairs(session_id)
        return self.get_capture(capture_id)  # type: ignore[return-value]

    def discard_last_capture(self, session_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM captures WHERE session_id = ? AND status IN ('recording', 'ready') ORDER BY seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            if not row:
                return None
            conn.execute("UPDATE captures SET status = 'discarded', completed_at = ? WHERE id = ?", (now_ms(), row["id"]))
            return self._row_to_capture(
                conn.execute("SELECT * FROM captures WHERE id = ?", (row["id"],)).fetchone()
            )

    def submit_visit(
        self,
        session_id: str,
        game_id: str,
        turn_index: int,
        darts: list[dict[str, Any]],
        *,
        player_id: str | None = None,
        is_bust: bool = False,
        is_checkout: bool = False,
        is_total_entry: bool = False,
    ) -> dict[str, Any]:
        norm = [normalize_dart(d) for d in darts]
        vid = secrets.token_hex(8)
        ts = now_ms()
        with self._connect() as conn:
            existing = conn.execute(
                "SELECT id, capture_id FROM visits WHERE session_id = ? AND game_id = ? AND turn_index = ?",
                (session_id, game_id, turn_index),
            ).fetchone()
            if existing:
                conn.execute(
                    """
                    UPDATE visits
                    SET darts_json = ?, dart_count = ?, is_bust = ?, is_checkout = ?, is_total_entry = ?
                    WHERE id = ?
                    """,
                    (json.dumps(norm), len(norm), int(is_bust), int(is_checkout), int(is_total_entry), existing["id"]),
                )
                vid = existing["id"]
                if existing["capture_id"]:
                    self._score_pair(conn, existing["capture_id"], vid)
            else:
                conn.execute(
                    """
                    INSERT INTO visits (
                        id, session_id, game_id, turn_index, player_id,
                        darts_json, dart_count, is_bust, is_checkout, is_total_entry, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        vid,
                        session_id,
                        game_id,
                        turn_index,
                        player_id,
                        json.dumps(norm),
                        len(norm),
                        int(is_bust),
                        int(is_checkout),
                        int(is_total_entry),
                        ts,
                    ),
                )

        # Pair immediately if a ready capture exists (pull-then-score) OR leave queued until
        # pull-out finishes (score-then-pull)!
        self.reconcile_pairs(session_id)
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM visits WHERE id = ?", (vid,)).fetchone()
            return self._row_to_visit(row)

    def delete_visit(self, session_id: str, game_id: str, turn_index: int) -> bool:
        """Undo reconciliation: remove a visit and release its capture back to 'ready'."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id, capture_id FROM visits WHERE session_id = ? AND game_id = ? AND turn_index = ?",
                (session_id, game_id, turn_index),
            ).fetchone()
            if not row:
                return False
            if row["capture_id"]:
                conn.execute("UPDATE captures SET status = 'ready' WHERE id = ? AND status = 'paired'", (row["capture_id"],))
            conn.execute("DELETE FROM visits WHERE id = ?", (row["id"],))
        self.reconcile_pairs(session_id)
        return True

    def reconcile_pairs(self, session_id: str) -> int:
        """
        FIFO-pair the oldest 'ready' physical captures with the oldest unpaired visits.
        Works identically whether the player enters scores before pulling darts or after pulling darts.
        """
        paired_now = 0
        with self._connect() as conn:
            while True:
                cap = conn.execute(
                    "SELECT id FROM captures WHERE session_id = ? AND status = 'ready' ORDER BY seq ASC LIMIT 1",
                    (session_id,),
                ).fetchone()
                visit = conn.execute(
                    "SELECT id FROM visits WHERE session_id = ? AND capture_id IS NULL ORDER BY created_at ASC LIMIT 1",
                    (session_id,),
                ).fetchone()
                if not cap or not visit:
                    break
                conn.execute("UPDATE visits SET capture_id = ? WHERE id = ?", (cap["id"], visit["id"]))
                conn.execute("UPDATE captures SET status = 'paired' WHERE id = ?", (cap["id"],))
                self._score_pair(conn, cap["id"], visit["id"])
                paired_now += 1
        return paired_now

    def _score_pair(self, conn: sqlite3.Connection, capture_id: str, visit_id: str) -> None:
        cap = conn.execute("SELECT * FROM captures WHERE id = ?", (capture_id,)).fetchone()
        visit = conn.execute("SELECT * FROM visits WHERE id = ?", (visit_id,)).fetchone()
        if not cap or not visit:
            return
        detected = json.loads(cap["detected_darts_json"])
        darts = json.loads(visit["darts_json"])
        uvs = [
            (float(d["uv"][0]), float(d["uv"][1])) if d.get("uv") else None
            for d in detected
        ]
        unscrambled = unscramble_visit(uvs, darts)

        shadow_pred = json.loads(cap["shadow_pred_json"]) if cap["shadow_pred_json"] else None
        shadow_match: int | None = None
        if shadow_pred is not None and not visit["is_total_entry"]:
            shadow_match = 1 if multiset_match(shadow_pred, darts) else 0

        conn.execute(
            "UPDATE visits SET unscrambled_json = ?, shadow_match = ? WHERE id = ?",
            (json.dumps(unscrambled), shadow_match, visit_id),
        )

    def paired_visit_count(self) -> int:
        with self._connect() as conn:
            return int(
                conn.execute("SELECT COUNT(*) AS n FROM visits WHERE capture_id IS NOT NULL AND is_total_entry = 0").fetchone()["n"]
            )

    def list_training_samples(self) -> list[dict[str, Any]]:
        """Return all clean paired dart samples with frame paths and session calibration."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT
                    v.id AS visit_id,
                    v.session_id,
                    v.darts_json,
                    v.unscrambled_json,
                    v.is_bust,
                    c.id AS capture_id,
                    c.empty_before_path,
                    c.dart_paths_json,
                    c.detected_darts_json,
                    s.calibration_json
                FROM visits v
                JOIN captures c ON c.id = v.capture_id
                JOIN sessions s ON s.id = v.session_id
                WHERE v.capture_id IS NOT NULL AND v.is_total_entry = 0
                ORDER BY v.created_at ASC
                """
            ).fetchall()

        samples: list[dict[str, Any]] = []
        for r in rows:
            cal = json.loads(r["calibration_json"]) if r["calibration_json"] else None
            dart_paths = json.loads(r["dart_paths_json"])
            unscrambled = json.loads(r["unscrambled_json"]) if r["unscrambled_json"] else []
            prev_path = r["empty_before_path"]
            for idx, item in enumerate(unscrambled):
                if idx >= len(dart_paths):
                    break
                curr_path = dart_paths[idx]
                if prev_path and curr_path:
                    samples.append(
                        {
                            "visit_id": r["visit_id"],
                            "session_id": r["session_id"],
                            "capture_id": r["capture_id"],
                            "frame_index": idx,
                            "prev_path": prev_path,
                            "curr_path": curr_path,
                            "label": item["label"],
                            "uv": item.get("uv"),
                            "ambiguous": bool(item.get("ambiguous")),
                            "calibration": cal,
                        }
                    )
                prev_path = curr_path
        return samples

    # --- Training runs ---

    def create_training_run(self, trigger: str, milestone_visits: int | None, device: str, epochs: int) -> str:
        rid = secrets.token_hex(8)
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO training_runs (id, created_at, status, trigger, milestone_visits, device, epochs)
                VALUES (?, ?, 'queued', ?, ?, ?, ?)
                """,
                (rid, now_ms(), trigger, milestone_visits, device, epochs),
            )
        return rid

    def update_training_run(self, run_id: str, **fields: Any) -> None:
        if not fields:
            return
        cols = []
        vals = []
        for k, v in fields.items():
            if k == "metrics":
                cols.append("metrics_json = ?")
                vals.append(json.dumps(v))
            else:
                cols.append(f"{k} = ?")
                vals.append(v)
        vals.append(run_id)
        with self._connect() as conn:
            conn.execute(f"UPDATE training_runs SET {', '.join(cols)} WHERE id = ?", vals)

    def list_training_runs(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM training_runs ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [self._row_to_run(r) for r in rows]

    def get_training_run(self, run_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM training_runs WHERE id = ?", (run_id,)).fetchone()
        return self._row_to_run(row) if row else None

    def has_active_training_run(self) -> bool:
        with self._connect() as conn:
            n = conn.execute("SELECT COUNT(*) AS n FROM training_runs WHERE status IN ('queued', 'running')").fetchone()["n"]
        return int(n) > 0

    # --- Row helpers ---

    @staticmethod
    def _row_to_session(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "token": row["token"],
            "created_at": row["created_at"],
            "ended_at": row["ended_at"],
            "player_id": row["player_id"],
            "player_name": row["player_name"],
            "game_mode": row["game_mode"],
            "camera_label": row["camera_label"],
            "zoom": row["zoom"],
            "angle_tag": row["angle_tag"],
            "lighting_tag": row["lighting_tag"],
            "calibration": json.loads(row["calibration_json"]) if row["calibration_json"] else None,
            "phone_seen_at": row["phone_seen_at"],
            "active_state": row["active_state"],
        }

    @staticmethod
    def _row_to_capture(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "session_id": row["session_id"],
            "seq": row["seq"],
            "created_at": row["created_at"],
            "completed_at": row["completed_at"],
            "status": row["status"],
            "empty_before_path": row["empty_before_path"],
            "dart_paths": json.loads(row["dart_paths_json"]),
            "empty_after_path": row["empty_after_path"],
            "diff_crops": json.loads(row["diff_crops_json"]),
            "detected_darts": json.loads(row["detected_darts_json"]),
            "motion_events": json.loads(row["motion_events_json"]),
            "shadow_pred": json.loads(row["shadow_pred_json"]) if row["shadow_pred_json"] else None,
            "shadow_model_id": row["shadow_model_id"],
        }

    @staticmethod
    def _row_to_visit(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "session_id": row["session_id"],
            "capture_id": row["capture_id"],
            "game_id": row["game_id"],
            "turn_index": row["turn_index"],
            "player_id": row["player_id"],
            "darts": json.loads(row["darts_json"]),
            "dart_count": row["dart_count"],
            "is_bust": bool(row["is_bust"]),
            "is_checkout": bool(row["is_checkout"]),
            "is_total_entry": bool(row["is_total_entry"]),
            "unscrambled": json.loads(row["unscrambled_json"]) if row["unscrambled_json"] else None,
            "shadow_match": None if row["shadow_match"] is None else bool(row["shadow_match"]),
            "created_at": row["created_at"],
        }

    @staticmethod
    def _row_to_run(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "created_at": row["created_at"],
            "finished_at": row["finished_at"],
            "status": row["status"],
            "trigger": row["trigger"],
            "milestone_visits": row["milestone_visits"],
            "device": row["device"],
            "train_sessions": row["train_sessions"],
            "val_sessions": row["val_sessions"],
            "train_samples": row["train_samples"],
            "val_samples": row["val_samples"],
            "epochs": row["epochs"],
            "current_epoch": row["current_epoch"],
            "train_loss": row["train_loss"],
            "val_loss": row["val_loss"],
            "tip_error_mm": row["tip_error_mm"],
            "dart_accuracy": row["dart_accuracy"],
            "visit_accuracy": row["visit_accuracy"],
            "model_path": row["model_path"],
            "error": row["error"],
            "metrics": json.loads(row["metrics_json"]) if row["metrics_json"] else None,
        }
