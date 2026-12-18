"""PyTorch GPU/CPU dart tip regressor, milestone trainer, and shadow-mode predictor."""

from __future__ import annotations

import math
import threading
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from .board import BOARD_RADIUS_MM, bed_center_uv, canonical_to_bed, multiset_match, point_to_bed_distance
from .db import Store, now_ms

try:
    import torch
    import torch.nn as nn
    from torch.utils.data import DataLoader, Dataset

    TORCH_AVAILABLE = True
except Exception:  # pragma: no cover - allows CPU-only environments without torch installed
    torch = None  # type: ignore[assignment]
    nn = None  # type: ignore[assignment]
    DataLoader = None  # type: ignore[assignment]
    Dataset = object  # type: ignore[assignment]
    TORCH_AVAILABLE = False


IMG_SIZE = 192


def detect_device_info() -> dict[str, Any]:
    if not TORCH_AVAILABLE:
        return {"torch": False, "cuda": False, "device": "cpu", "gpu_name": None}
    if torch.cuda.is_available():
        name = torch.cuda.get_device_name(0)
        return {"torch": True, "cuda": True, "device": "cuda", "gpu_name": name}
    return {"torch": True, "cuda": False, "device": "cpu", "gpu_name": None}


def warp_board_square(bgr: np.ndarray, cal: dict[str, Any] | None, size: int = IMG_SIZE) -> np.ndarray:
    """Warp a camera image into a canonical square centered on the dartboard ([-1.2, 1.2]^2)."""
    if cal and cal.get("homography"):
        H_c2i = np.asarray(cal["homography"], dtype=np.float64)
        # Map pixel (ox, oy) in [0, size] -> canonical (u, v) in [-1.2, 1.2].
        scale = 2.4 / float(size)
        T_out_to_canon = np.array(
            [[scale, 0.0, -1.2], [0.0, scale, -1.2], [0.0, 0.0, 1.0]],
            dtype=np.float64,
        )
        # cv2.warpPerspective with WARP_INVERSE_MAP maps dst pixel -> src pixel via M.
        M = H_c2i @ T_out_to_canon
        return cv2.warpPerspective(bgr, M, (size, size), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
    return cv2.resize(bgr, (size, size), interpolation=cv2.INTER_AREA)


def build_diff_tensor_np(prev_bgr: np.ndarray, curr_bgr: np.ndarray, cal: dict[str, Any] | None) -> np.ndarray:
    """
    Build a 6-channel float32 tensor [curr_RGB (3), signed_diff_RGB (3)] in canonical board view.
    """
    prev_sq = warp_board_square(prev_bgr, cal, IMG_SIZE).astype(np.float32) / 255.0
    curr_sq = warp_board_square(curr_bgr, cal, IMG_SIZE).astype(np.float32) / 255.0
    diff_sq = curr_sq - prev_sq
    stacked = np.concatenate([curr_sq, diff_sq], axis=2)  # H x W x 6
    return np.transpose(stacked, (2, 0, 1)).astype(np.float32)  # 6 x H x W


if TORCH_AVAILABLE:

    class DartTipNet(nn.Module):
        """Compact CNN that regresses canonical dart tip (u, v) from canonical [curr, diff] pairs."""

        def __init__(self) -> None:
            super().__init__()
            self.features = nn.Sequential(
                nn.Conv2d(6, 32, kernel_size=5, stride=2, padding=2),
                nn.BatchNorm2d(32),
                nn.ReLU(inplace=True),
                nn.Conv2d(32, 64, kernel_size=3, stride=2, padding=1),
                nn.BatchNorm2d(64),
                nn.ReLU(inplace=True),
                nn.Conv2d(64, 128, kernel_size=3, stride=2, padding=1),
                nn.BatchNorm2d(128),
                nn.ReLU(inplace=True),
                nn.Conv2d(128, 192, kernel_size=3, stride=2, padding=1),
                nn.BatchNorm2d(192),
                nn.ReLU(inplace=True),
                nn.Conv2d(192, 256, kernel_size=3, stride=2, padding=1),
                nn.BatchNorm2d(256),
                nn.ReLU(inplace=True),
                nn.AdaptiveAvgPool2d((1, 1)),
            )
            self.head = nn.Sequential(
                nn.Flatten(),
                nn.Linear(256, 128),
                nn.ReLU(inplace=True),
                nn.Dropout(0.15),
                nn.Linear(128, 2),
                nn.Tanh(),
            )

        def forward(self, x: Any) -> Any:
            # Output in [-1.25, 1.25] so misses just outside outer double wire are representable.
            return self.head(self.features(x)) * 1.25


    class _DartSampleDataset(Dataset):  # type: ignore[misc]
        def __init__(self, items: list[dict[str, Any]], data_root: Path, augment: bool = False):
            self.items = items
            self.data_root = data_root
            self.augment = augment

        def __len__(self) -> int:
            return len(self.items)

        def __getitem__(self, idx: int) -> tuple[Any, Any, int, int, str]:
            it = self.items[idx]
            prev_bgr = cv2.imread(str(self.data_root / it["prev_path"]))
            curr_bgr = cv2.imread(str(self.data_root / it["curr_path"]))
            if prev_bgr is None or curr_bgr is None:
                x = np.zeros((6, IMG_SIZE, IMG_SIZE), dtype=np.float32)
            else:
                x = build_diff_tensor_np(prev_bgr, curr_bgr, it.get("calibration"))

            # Only use the diff-localized tip when it agrees with the human-labeled bed
            # (within ~5mm of the bed boundary); otherwise anchor to the human label's bed centroid
            # so the model learns from manual labels instead of copying CV heuristic errors.
            lbl = it["label"]
            uv = it.get("uv")
            s_lbl, m_lbl = int(lbl["s"]), int(lbl["m"])
            if (
                uv is not None
                and not it.get("ambiguous")
                and point_to_bed_distance(float(uv[0]), float(uv[1]), s_lbl, m_lbl) <= 0.03
            ):
                u, v = float(uv[0]), float(uv[1])
            else:
                u, v = bed_center_uv(s_lbl, m_lbl)

            if self.augment:
                # Subtle brightness/noise jitter so model generalizes across room lighting.
                gain = float(np.random.uniform(0.9, 1.1))
                x[:3] = np.clip(x[:3] * gain, 0.0, 1.0)

            y = np.array([u, v], dtype=np.float32)
            return torch.from_numpy(x), torch.from_numpy(y), int(lbl["s"]), int(lbl["m"]), str(it["visit_id"])


class TrainerManager:
    """Manages background PyTorch training runs and caches the active shadow-mode model."""

    def __init__(self, store: Store, data_root: Path):
        self.store = store
        self.data_root = data_root
        self.models_dir = data_root / "models"
        self.models_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._train_lock = threading.Lock()
        self._model: Any = None
        self._model_id: str | None = None
        self._device_info = detect_device_info()
        self._load_active_model()

    @property
    def device_info(self) -> dict[str, Any]:
        return self._device_info

    @property
    def active_model_id(self) -> str | None:
        return self._model_id

    def _load_active_model(self) -> None:
        if not TORCH_AVAILABLE:
            return
        settings = self.store.get_settings()
        mid = settings.get("active_model_id")
        if not mid:
            return
        run = self.store.get_training_run(mid)
        if not run or not run.get("model_path"):
            return
        path = self.data_root / run["model_path"]
        if not path.exists():
            return
        try:
            model = DartTipNet()
            device = torch.device(self._device_info["device"])
            state = torch.load(str(path), map_location=device, weights_only=True)
            model.load_state_dict(state)
            model.to(device)
            model.eval()
            with self._lock:
                self._model = model
                self._model_id = mid
        except Exception:
            pass

    def predict_dart_shadow(
        self,
        prev_bgr: np.ndarray,
        curr_bgr: np.ndarray,
        cal: dict[str, Any] | None,
        heuristic_uv: list[float] | None,
    ) -> tuple[dict[str, int], str]:
        """
        Predict a dart bed in shadow mode. Uses the active trained DartTipNet if available,
        otherwise falls back to calibrated diff-heuristic baseline so shadow eval works from day 1.
        """
        with self._lock:
            model = self._model
            mid = self._model_id

        if TORCH_AVAILABLE and model is not None and mid is not None:
            x_np = build_diff_tensor_np(prev_bgr, curr_bgr, cal)
            device = torch.device(self._device_info["device"])
            with torch.no_grad():
                tensor = torch.from_numpy(x_np).unsqueeze(0).to(device)
                pred = model(tensor)[0].detach().cpu().numpy()
            return canonical_to_bed(float(pred[0]), float(pred[1])), mid

        if heuristic_uv is not None:
            return canonical_to_bed(float(heuristic_uv[0]), float(heuristic_uv[1])), "cv-baseline"

        return {"s": 0, "m": 0}, "cv-baseline"

    def maybe_trigger_milestone(self) -> str | None:
        with self._train_lock:
            settings = self.store.get_settings()
            if not settings.get("auto_train_milestones", True):
                return None
            if self.store.has_active_training_run():
                return None

            paired = self.store.paired_visit_count()
            milestones = sorted(int(m) for m in settings.get("milestones", [25, 100, 250, 500, 1000, 2000]))
            last_triggered = int(settings.get("last_milestone_triggered", 0))
            reached = [m for m in milestones if last_triggered < m <= paired]
            if not reached:
                return None

            target_milestone = reached[-1]
            self.store.update_settings({"last_milestone_triggered": target_milestone})
            return self._start_training_locked(trigger="milestone", milestone_visits=target_milestone, epochs=12)

    def start_training(self, trigger: str = "manual", milestone_visits: int | None = None, epochs: int = 12) -> str:
        with self._train_lock:
            return self._start_training_locked(trigger=trigger, milestone_visits=milestone_visits, epochs=epochs)

    def _start_training_locked(self, trigger: str, milestone_visits: int | None, epochs: int) -> str:
        if self.store.has_active_training_run():
            raise RuntimeError("A training run is already in progress.")

        dev_label = (
            f"cuda ({self._device_info['gpu_name']})"
            if self._device_info["cuda"]
            else "cpu"
        )
        run_id = self.store.create_training_run(trigger, milestone_visits, dev_label, epochs)
        thread = threading.Thread(target=self._run_training, args=(run_id, epochs), daemon=True)
        thread.start()
        return run_id

    def _run_training(self, run_id: str, epochs: int) -> None:
        self.store.update_training_run(run_id, status="running")
        try:
            samples = self.store.list_training_samples()
            if len(samples) < 6:
                raise ValueError(f"Need at least 6 labeled dart samples to train (have {len(samples)}).")

            # Strict session-held-out split when >= 2 sessions exist; honest visit split fallback when 1 session.
            session_ids = list(dict.fromkeys(s["session_id"] for s in samples))
            split_mode = "session_holdout"
            if len(session_ids) >= 2:
                val_count = max(1, int(round(len(session_ids) * 0.2)))
                val_sessions = set(session_ids[-val_count:])
                train_items = [s for s in samples if s["session_id"] not in val_sessions]
                val_items = [s for s in samples if s["session_id"] in val_sessions]
                if not train_items or not val_items:
                    split_mode = "visit_holdout"
            else:
                split_mode = "visit_holdout"

            if split_mode == "visit_holdout":
                visit_ids = list(dict.fromkeys(s["visit_id"] for s in samples))
                val_v = set(visit_ids[max(1, int(len(visit_ids) * 0.8)) :])
                train_items = [s for s in samples if s["visit_id"] not in val_v]
                val_items = [s for s in samples if s["visit_id"] in val_v]
                if not val_items:
                    val_items = train_items[-1:]
                    train_items = train_items[:-1]

            train_sess_n = len({s["session_id"] for s in train_items})
            val_sess_n = len({s["session_id"] for s in val_items})
            self.store.update_training_run(
                run_id,
                train_sessions=train_sess_n,
                val_sessions=val_sess_n,
                train_samples=len(train_items),
                val_samples=len(val_items),
            )

            if not TORCH_AVAILABLE:
                raise RuntimeError("PyTorch is not installed in this container.")

            device = torch.device(self._device_info["device"])
            model = DartTipNet().to(device)
            opt = torch.optim.AdamW(model.parameters(), lr=1.5e-3, weight_decay=1e-4)
            loss_fn = nn.SmoothL1Loss()

            train_ds = _DartSampleDataset(train_items, self.data_root, augment=True)
            val_ds = _DartSampleDataset(val_items, self.data_root, augment=False)
            train_loader = DataLoader(train_ds, batch_size=min(16, len(train_ds)), shuffle=True)
            val_loader = DataLoader(val_ds, batch_size=min(16, len(val_ds)), shuffle=False)

            last_train_loss = 0.0
            last_val_loss = 0.0
            for epoch in range(1, epochs + 1):
                model.train()
                t_loss = 0.0
                t_n = 0
                for xb, yb, _, _, _ in train_loader:
                    xb, yb = xb.to(device), yb.to(device)
                    opt.zero_grad()
                    out = model(xb)
                    loss = loss_fn(out, yb)
                    loss.backward()
                    opt.step()
                    t_loss += float(loss.item()) * len(xb)
                    t_n += len(xb)
                last_train_loss = t_loss / max(t_n, 1)

                model.eval()
                v_loss = 0.0
                v_n = 0
                with torch.no_grad():
                    for xb, yb, _, _, _ in val_loader:
                        xb, yb = xb.to(device), yb.to(device)
                        out = model(xb)
                        v_loss += float(loss_fn(out, yb).item()) * len(xb)
                        v_n += len(xb)
                last_val_loss = v_loss / max(v_n, 1)

                self.store.update_training_run(
                    run_id,
                    current_epoch=epoch,
                    train_loss=round(last_train_loss, 5),
                    val_loss=round(last_val_loss, 5),
                )

            # Final validation evaluation: tip error (mm), per-dart accuracy, and 3-dart visit accuracy.
            model.eval()
            tip_errs_mm: list[float] = []
            dart_hits = 0
            dart_total = 0
            visit_preds: dict[str, list[dict[str, int]]] = {}
            visit_truth: dict[str, list[dict[str, int]]] = {}

            with torch.no_grad():
                for xb, yb, ss, ms, vids in val_loader:
                    xb = xb.to(device)
                    preds = model(xb).detach().cpu().numpy()
                    targets = yb.numpy()
                    for i in range(len(preds)):
                        pu, pv = float(preds[i, 0]), float(preds[i, 1])
                        tu, tv = float(targets[i, 0]), float(targets[i, 1])
                        tip_errs_mm.append(math.hypot(pu - tu, pv - tv) * BOARD_RADIUS_MM)
                        pred_bed = canonical_to_bed(pu, pv)
                        true_bed = {"s": int(ss[i]), "m": int(ms[i])}
                        if pred_bed == true_bed:
                            dart_hits += 1
                        dart_total += 1
                        vid = str(vids[i])
                        visit_preds.setdefault(vid, []).append(pred_bed)
                        visit_truth.setdefault(vid, []).append(true_bed)

            visit_hits = sum(1 for vid in visit_truth if multiset_match(visit_preds[vid], visit_truth[vid]))
            dart_acc = dart_hits / max(dart_total, 1)
            visit_acc = visit_hits / max(len(visit_truth), 1)
            mean_mm = float(np.mean(tip_errs_mm)) if tip_errs_mm else 0.0

            rel_model_path = f"models/dart_tip_{run_id}.pt"
            abs_model_path = self.data_root / rel_model_path
            torch.save(model.state_dict(), str(abs_model_path))

            # Only promote to active shadow model if there isn't one yet or this model
            # beats/ties the active model on validation dart accuracy (with tip error tie-break).
            should_promote = True
            prev_active_id = self.store.get_settings().get("active_model_id")
            if prev_active_id:
                prev_run = self.store.get_training_run(prev_active_id)
                if prev_run and prev_run.get("status") == "completed":
                    prev_acc = float(prev_run.get("dart_accuracy") or 0.0)
                    prev_mm = float(prev_run.get("tip_error_mm") or 1e9)
                    if dart_acc < prev_acc or (dart_acc == prev_acc and mean_mm > prev_mm):
                        should_promote = False

            self.store.update_training_run(
                run_id,
                status="completed",
                finished_at=now_ms(),
                tip_error_mm=round(mean_mm, 2),
                dart_accuracy=round(dart_acc, 4),
                visit_accuracy=round(visit_acc, 4),
                model_path=rel_model_path,
                metrics={"split_mode": split_mode, "promoted": should_promote},
            )

            if should_promote:
                self.store.update_settings({"active_model_id": run_id})
                with self._lock:
                    self._model = model
                    self._model_id = run_id
        except Exception as exc:
            self.store.update_training_run(
                run_id,
                status="failed",
                finished_at=now_ms(),
                error=str(exc),
            )
