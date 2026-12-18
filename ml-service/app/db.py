"""SQLite storage and FIFO visit pairing for Superdarts ML capture & training."""

from __future__ import annotations

from contextlib import contextmanager
import json
import secrets
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterator

from .board import multiset_match, normalize_dart, unscramble_visit

DEFAULT_MILESTONES = [25, 100, 250, 500, 1000, 2000]
DEFAULT_BED_TARGET = 15
CAPTURE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000  # 24 hours


def now_ms() -> int:
    return int(time.time() * 1000)


class Store:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock_guard = threading.Lock()
        self._session_locks: dict[str, threading.Lock] = {}
        self._init_schema()

    def session_lock(self, session_id: str) -> threading.Lock:
        with self._lock_guard:
            lock = self._session_locks.get(session_id)
            if lock is None:
                lock = threading.Lock()
                self._session_locks[session_id] = lock
            return lock

    @contextmanager
    def _conn(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA foreign_keys=ON")
            if write:
                conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
                if write and conn.in_transaction:
                    conn.execute("COMMIT")
            except Exception:
                if write and conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._conn(write=False) as conn:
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
                    client_capture_id TEXT,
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
                    excluded INTEGER NOT NULL DEFAULT 0,
                    pairing_suspect INTEGER NOT NULL DEFAULT 0,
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
        with self._conn(write=True) as conn:
            # Safe additive migrations for databases created before these columns existed.
            cap_cols = {r["name"] for r in conn.execute("PRAGMA table_info(captures)").fetchall()}
            if "client_capture_id" not in cap_cols:
                conn.execute("ALTER TABLE captures ADD COLUMN client_capture_id TEXT")
            visit_cols = {r["name"] for r in conn.execute("PRAGMA table_info(visits)").fetchall()}
            if "excluded" not in visit_cols:
                conn.execute("ALTER TABLE visits ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0")
            if "pairing_suspect" not in visit_cols:
                conn.execute("ALTER TABLE visits ADD COLUMN pairing_suspect INTEGER NOT NULL DEFAULT 0")

            conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_captures_session_client_id "
                "ON captures(session_id, client_capture_id) WHERE client_capture_id IS NOT NULL"
            )

            # Recover from any container crash/restart that left a training run stuck in queued/running.
            conn.execute(
                """
                UPDATE training_runs
                SET status = 'failed', finished_at = ?, error = COALESCE(error, 'Interrupted by server restart')
                WHERE status IN ('queued', 'running')
                """,
                (now_ms(),),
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
        with self._conn() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
        return {r["key"]: json.loads(r["value"]) for r in rows}

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        allowed = {"auto_train_milestones", "milestones", "bed_target", "active_model_id", "last_milestone_triggered"}
        with self._conn(write=True) as conn:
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
        with self._conn(write=True) as conn:
            conn.execute(
                """
                INSERT INTO sessions (id, token, created_at, player_id, player_name, game_mode, angle_tag, lighting_tag)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (sid, token, ts, player_id, player_name, game_mode, angle_tag or "default", lighting_tag or "default"),
            )
        return self.get_session(sid)  # type: ignore[return-value]

    def get_session(self, session_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            return self._row_to_session(row) if row else None

    def is_session_token_valid(self, sess: dict[str, Any], token: str | None) -> bool:
        if not token or not secrets.compare_digest(sess["token"], token):
            return False
        if sess.get("ended_at") is not None:
            return False
        if (now_ms() - int(sess["created_at"])) > CAPTURE_TOKEN_TTL_MS:
            return False
        return True

    def touch_phone(
        self,
        session_id: str,
        camera_label: str | None = None,
        zoom: float | None = None,
        active_state: str | None = None,
    ) -> None:
        with self._conn(write=True) as conn:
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
        with self._conn(write=True) as conn:
            conn.execute(
                "UPDATE sessions SET calibration_json = ?, phone_seen_at = ? WHERE id = ?",
                (json.dumps(cal), now_ms(), session_id),
            )

    def end_session(self, session_id: str) -> None:
        with self._conn(write=True) as conn:
            conn.execute("UPDATE sessions SET ended_at = ?, active_state = 'ended' WHERE id = ?", (now_ms(), session_id))

    def get_session_status(self, session_id: str) -> dict[str, Any] | None:
        sess = self.get_session(session_id)
        if not sess:
            return None
        with self._conn() as conn:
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
                "SELECT COUNT(*) AS n FROM visits WHERE session_id = ? AND capture_id IS NULL AND NOT (excluded = 1 AND dart_count = 0)",
                (session_id,),
            ).fetchone()["n"]
            suspect_visits = conn.execute(
                "SELECT COUNT(*) AS n FROM visits WHERE session_id = ? AND pairing_suspect = 1",
                (session_id,),
            ).fetchone()["n"]
            shadow_stats = conn.execute(
                """
                SELECT COUNT(*) AS total, SUM(CASE WHEN shadow_match = 1 THEN 1 ELSE 0 END) AS exact
                FROM visits WHERE session_id = ? AND shadow_match IS NOT NULL AND excluded = 0 AND pairing_suspect = 0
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
                "suspect": int(suspect_visits or 0),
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

    def get_or_open_capture(self, session_id: str, client_capture_id: str | None = None) -> dict[str, Any]:
        """
        Look up or create a capture row for the phone's current physical visit.
        When `client_capture_id` is supplied, retries are idempotent and a new client_capture_id
        never appends to a stale previous recording capture (which is finalized/discarded instead).
        """
        with self._conn(write=True) as conn:
            if client_capture_id:
                existing = conn.execute(
                    "SELECT * FROM captures WHERE session_id = ? AND client_capture_id = ?",
                    (session_id, client_capture_id),
                ).fetchone()
                if existing:
                    return self._row_to_capture(existing)

                # Close any older still-recording capture from a previous visit (e.g. missed empty_after upload).
                stale_rows = conn.execute(
                    "SELECT id, dart_paths_json FROM captures WHERE session_id = ? AND status = 'recording'",
                    (session_id,),
                ).fetchall()
                ts = now_ms()
                for st in stale_rows:
                    has_darts = len(json.loads(st["dart_paths_json"])) > 0
                    conn.execute(
                        "UPDATE captures SET status = ?, completed_at = ? WHERE id = ?",
                        ("ready" if has_darts else "discarded", ts, st["id"]),
                    )
            else:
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
                """
                INSERT INTO captures (id, session_id, seq, client_capture_id, created_at, status)
                VALUES (?, ?, ?, ?, ?, 'recording')
                """,
                (cid, session_id, int(last_seq) + 1, client_capture_id, now_ms()),
            )
            row = conn.execute("SELECT * FROM captures WHERE id = ?", (cid,)).fetchone()
            return self._row_to_capture(row)

    def get_capture(self, capture_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM captures WHERE id = ?", (capture_id,)).fetchone()
            return self._row_to_capture(row) if row else None

    def update_capture_frame(
        self,
        capture_id: str,
        *,
        empty_before_path: str | None = None,
        dart_index: int | None = None,
        dart_path: str | None = None,
        diff_crop_path: str | None = None,
        detected_dart: dict[str, Any] | None = None,
        empty_after_path: str | None = None,
        motion_event: dict[str, Any] | None = None,
        finalize: bool = False,
        discard_if_empty: bool = False,
        shadow_pred: list[dict[str, int]] | None = None,
        shadow_model_id: str | None = None,
    ) -> dict[str, Any]:
        with self._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM captures WHERE id = ?", (capture_id,)).fetchone()
            if not row:
                raise ValueError(f"Capture {capture_id} not found")
            dart_paths: list[str] = json.loads(row["dart_paths_json"])
            diff_crops: list[str | None] = json.loads(row["diff_crops_json"])
            detected_darts: list[dict[str, Any] | None] = json.loads(row["detected_darts_json"])
            motion_events: list[dict[str, Any]] = json.loads(row["motion_events_json"])

            if dart_path is not None:
                if dart_index is not None and dart_index >= 1:
                    pos = dart_index - 1
                    while len(dart_paths) <= pos:
                        dart_paths.append("")
                    while len(diff_crops) <= pos:
                        diff_crops.append(None)
                    while len(detected_darts) <= pos:
                        detected_darts.append(None)
                    dart_paths[pos] = dart_path
                    diff_crops[pos] = diff_crop_path
                    detected_darts[pos] = detected_dart
                else:
                    dart_paths.append(dart_path)
                    diff_crops.append(diff_crop_path)
                    detected_darts.append(detected_dart)

            if motion_event is not None:
                motion_events.append(motion_event)

            next_status = row["status"]
            completed_at = row["completed_at"]
            has_darts = any(bool(p) for p in dart_paths)
            if finalize and next_status == "recording":
                if has_darts:
                    next_status = "ready"
                    completed_at = now_ms()
                elif discard_if_empty:
                    next_status = "discarded"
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
        """
        Discard the most recent capture in this session.
        Handles recording, ready, AND already-paired captures (marking the paired visit excluded
        so bad pairs can be cleanly removed without shifting later visits).
        """
        with self._conn(write=True) as conn:
            row = conn.execute(
                "SELECT * FROM captures WHERE session_id = ? AND status IN ('recording', 'ready', 'paired') ORDER BY seq DESC LIMIT 1",
                (session_id,),
            ).fetchone()
            if not row:
                return None
            if row["status"] == "paired":
                conn.execute(
                    "UPDATE visits SET capture_id = NULL, excluded = 1, shadow_match = NULL WHERE capture_id = ?",
                    (row["id"],),
                )
            conn.execute("UPDATE captures SET status = 'discarded', completed_at = ? WHERE id = ?", (now_ms(), row["id"]))
            updated = conn.execute("SELECT * FROM captures WHERE id = ?", (row["id"],)).fetchone()
            return self._row_to_capture(updated)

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
        exclude_from_training: bool = False,
    ) -> dict[str, Any]:
        norm = [normalize_dart(d) for d in darts]
        non_miss_count = sum(1 for d in norm if d["m"] > 0)
        # All-miss visits (0 darts on board) have no physical dart frames to pair with.
        all_misses = (not is_total_entry) and len(norm) > 0 and non_miss_count == 0
        excluded_flag = 1 if (exclude_from_training or is_total_entry or all_misses) else 0

        vid = secrets.token_hex(8)
        ts = now_ms()
        with self._conn(write=True) as conn:
            existing = conn.execute(
                "SELECT id, capture_id FROM visits WHERE session_id = ? AND game_id = ? AND turn_index = ?",
                (session_id, game_id, turn_index),
            ).fetchone()
            if existing:
                conn.execute(
                    """
                    UPDATE visits
                    SET darts_json = ?, dart_count = ?, is_bust = ?, is_checkout = ?, is_total_entry = ?, excluded = ?
                    WHERE id = ?
                    """,
                    (
                        json.dumps(norm),
                        len(norm),
                        int(is_bust),
                        int(is_checkout),
                        int(is_total_entry),
                        excluded_flag,
                        existing["id"],
                    ),
                )
                vid = existing["id"]
                if existing["capture_id"]:
                    self._score_pair(conn, existing["capture_id"], vid)
            else:
                conn.execute(
                    """
                    INSERT INTO visits (
                        id, session_id, game_id, turn_index, player_id,
                        darts_json, dart_count, is_bust, is_checkout, is_total_entry, excluded, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                        excluded_flag,
                        ts,
                    ),
                )

        self.reconcile_pairs(session_id)
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM visits WHERE id = ?", (vid,)).fetchone()
            return self._row_to_visit(row)

    def delete_visit(self, session_id: str, game_id: str, turn_index: int) -> bool:
        """Undo reconciliation: remove a visit and release its capture back to 'ready'."""
        with self._conn(write=True) as conn:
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
        FIFO-pair the oldest 'ready' physical captures with the oldest unpaired visits inside
        an IMMEDIATE write transaction. Excludes all-miss visits (0 board darts) from stealing
        physical captures, and flags large dart-count mismatches as `pairing_suspect`.
        """
        paired_now = 0
        with self._conn(write=True) as conn:
            while True:
                cap = conn.execute(
                    "SELECT id FROM captures WHERE session_id = ? AND status = 'ready' ORDER BY seq ASC LIMIT 1",
                    (session_id,),
                ).fetchone()
                # Select oldest unpaired visit that can correspond to a physical capture
                # (all-miss visits are skipped because 0 darts landed on the board).
                visits = conn.execute(
                    "SELECT id, darts_json, is_total_entry FROM visits WHERE session_id = ? AND capture_id IS NULL ORDER BY created_at ASC",
                    (session_id,),
                ).fetchall()
                visit = None
                for v in visits:
                    v_darts = json.loads(v["darts_json"])
                    if v["is_total_entry"] or any(int(d.get("m", 0)) > 0 for d in v_darts):
                        visit = v
                        break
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
        dart_paths = [p for p in json.loads(cap["dart_paths_json"]) if p]
        detected = json.loads(cap["detected_darts_json"])
        darts = json.loads(visit["darts_json"])

        # Dart-count sanity check: if physical dart count disagrees with non-miss label count by > 1
        # (and disagrees with total label count by > 1), flag the pair as suspect so it won't corrupt training.
        non_miss = sum(1 for d in darts if int(d.get("m", 0)) > 0)
        n_frames = len(dart_paths)
        suspect = 0
        if not visit["is_total_entry"]:
            if abs(n_frames - non_miss) > 1 and abs(n_frames - len(darts)) > 1:
                suspect = 1

        uvs = [
            (float(d["uv"][0]), float(d["uv"][1])) if isinstance(d, dict) and d.get("uv") else None
            for d in detected
        ]
        unscrambled = unscramble_visit(uvs, darts)

        shadow_pred = json.loads(cap["shadow_pred_json"]) if cap["shadow_pred_json"] else None
        shadow_match: int | None = None
        if shadow_pred is not None and not visit["is_total_entry"] and not visit["excluded"] and not suspect:
            shadow_match = 1 if multiset_match(shadow_pred, darts) else 0

        conn.execute(
            "UPDATE visits SET unscrambled_json = ?, shadow_match = ?, pairing_suspect = ? WHERE id = ?",
            (json.dumps(unscrambled), shadow_match, suspect, visit_id),
        )

    def paired_visit_count(self) -> int:
        with self._conn() as conn:
            return int(
                conn.execute(
                    "SELECT COUNT(*) AS n FROM visits WHERE capture_id IS NOT NULL AND is_total_entry = 0 AND excluded = 0 AND pairing_suspect = 0"
                ).fetchone()["n"]
            )

    def list_training_samples(self) -> list[dict[str, Any]]:
        """Return all clean, non-excluded, non-suspect paired dart samples with frame paths and session calibration."""
        with self._conn() as conn:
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
                WHERE v.capture_id IS NOT NULL
                  AND v.is_total_entry = 0
                  AND v.excluded = 0
                  AND v.pairing_suspect = 0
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
                if curr_path:
                    prev_path = curr_path
        return samples

    # --- Training runs ---

    def create_training_run(self, trigger: str, milestone_visits: int | None, device: str, epochs: int) -> str:
        rid = secrets.token_hex(8)
        with self._conn(write=True) as conn:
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
        with self._conn(write=True) as conn:
            conn.execute(f"UPDATE training_runs SET {', '.join(cols)} WHERE id = ?", vals)

    def list_training_runs(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._conn() as conn:
            rows = conn.execute("SELECT * FROM training_runs ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [self._row_to_run(r) for r in rows]

    def get_training_run(self, run_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM training_runs WHERE id = ?", (run_id,)).fetchone()
        return self._row_to_run(row) if row else None

    def has_active_training_run(self) -> bool:
        with self._conn() as conn:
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
            "client_capture_id": row["client_capture_id"],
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
            "excluded": bool(row["excluded"]),
            "pairing_suspect": bool(row["pairing_suspect"]),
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
