"""Single-dart diff isolation, heuristic tip estimation, and diff crop extraction."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import cv2
import numpy as np

from .board import canonical_to_bed
from .calibration import pixel_to_canonical


def isolate_dart_diff(
    prev_bgr: np.ndarray,
    curr_bgr: np.ndarray,
    cal: dict[str, Any] | None = None,
    crop_out: Path | None = None,
) -> dict[str, Any]:
    """
    Isolate the single newly landed dart via frame differencing between consecutive
    settled keyframes, estimate its entry tip pixel (x, y), project to canonical board
    coordinates (u, v) if calibrated, and optionally write an annotated crop preview.
    """
    if prev_bgr.shape != curr_bgr.shape:
        curr_bgr = cv2.resize(curr_bgr, (prev_bgr.shape[1], prev_bgr.shape[0]))

    h, w = curr_bgr.shape[:2]
    diff = cv2.absdiff(curr_bgr, prev_bgr)
    # Max channel diff preserves colored flights & thin shafts better than grayscale luminance averaging.
    ch_max = np.max(diff, axis=2)
    blur = cv2.GaussianBlur(ch_max, (3, 3), 0)

    # Adaptive threshold: above camera noise floor while keeping thin dart barrels & points intact.
    peak = float(np.percentile(blur, 99.5))
    thresh_val = max(18, min(60, int(peak * 0.35)))
    _, mask = cv2.threshold(blur, thresh_val, 255, cv2.THRESH_BINARY)

    # Close BEFORE any opening (and skip aggressive opening) so thin 2-3px dart shafts aren't eroded away.
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k_close)

    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    min_area = max(20.0, (h * w) * 0.00004)
    valid = [c for c in contours if cv2.contourArea(c) >= min_area]

    if not valid:
        return {
            "found": False,
            "tip_px": None,
            "uv": None,
            "pred_bed": None,
            "bbox": None,
            "area": 0.0,
        }

    # Pick the largest newly appeared blob, then merge nearby fragments (e.g. a bright flight
    # separated from a thin shaft where the shaft crosses a similarly-colored sisal bed).
    main = max(valid, key=cv2.contourArea)
    mx, my, mw, mh = cv2.boundingRect(main)
    mcx, mcy = mx + mw * 0.5, my + mh * 0.5
    merge_radius = max(80.0, min(h, w) * 0.25)

    cluster = []
    for c in valid:
        cx_i, cy_i, cw_i, ch_i = cv2.boundingRect(c)
        dist = float(np.hypot((cx_i + cw_i * 0.5) - mcx, (cy_i + ch_i * 0.5) - mcy))
        if dist <= merge_radius:
            cluster.append(c)

    all_pts = np.vstack(cluster)
    area = float(sum(cv2.contourArea(c) for c in cluster))
    bx, by, bw, bh = cv2.boundingRect(all_pts)

    # Estimate tip along principal axis using FILLED interior pixels (not just contour vertices):
    # the flight half has substantially more pixel mass / lateral spread than the slender point half.
    comp_mask = np.zeros((bh, bw), dtype=np.uint8)
    for c in cluster:
        shifted = c - np.array([[[bx, by]]], dtype=np.int32)
        cv2.drawContours(comp_mask, [shifted], -1, 255, thickness=cv2.FILLED)
    nz = cv2.findNonZero(comp_mask)
    if nz is not None and len(nz) >= 8:
        pts = nz.reshape(-1, 2).astype(np.float64) + np.array([bx, by], dtype=np.float64)
        mean = pts.mean(axis=0)
        centered = pts - mean
        cov = np.cov(centered.T)
        eigvals, eigvecs = np.linalg.eigh(cov)
        major = eigvecs[:, int(np.argmax(eigvals))]
        proj = centered @ major
        p_min, p_max = float(proj.min()), float(proj.max())
        mid = 0.5 * (p_min + p_max)

        mass_a = int(np.sum(proj <= mid))
        mass_b = int(np.sum(proj > mid))

        # The slender metal point lies at the extreme end of the lighter (lower-mass) half.
        tip_idx = int(np.argmin(proj)) if mass_a <= mass_b else int(np.argmax(proj))
        tip_x, tip_y = float(pts[tip_idx, 0]), float(pts[tip_idx, 1])
    else:
        pts = all_pts.reshape(-1, 2).astype(np.float64)
        mean = pts.mean(axis=0)
        tip_x, tip_y = float(mean[0]), float(mean[1])

    uv = pixel_to_canonical(tip_x, tip_y, cal) if cal else None
    pred_bed = canonical_to_bed(uv[0], uv[1]) if uv is not None else None

    if crop_out is not None:
        pad = max(36, int(max(bw, bh) * 0.45))
        x0 = max(0, bx - pad)
        y0 = max(0, by - pad)
        x1 = min(w, bx + bw + pad)
        y1 = min(h, by + bh + pad)
        crop = curr_bgr[y0:y1, x0:x1].copy()
        # Draw a crisp crosshair at the estimated tip inside the saved crop.
        cx_i = int(round(tip_x - x0))
        cy_i = int(round(tip_y - y0))
        cv2.circle(crop, (cx_i, cy_i), 7, (60, 230, 120), 2)
        cv2.drawMarker(crop, (cx_i, cy_i), (60, 230, 120), cv2.MARKER_CROSS, 14, 1)
        crop_out.parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(crop_out), crop, [int(cv2.IMWRITE_JPEG_QUALITY), 88])

    return {
        "found": True,
        "tip_px": [round(tip_x, 2), round(tip_y, 2)],
        "uv": [round(uv[0], 5), round(uv[1], 5)] if uv is not None else None,
        "pred_bed": pred_bed,
        "bbox": [int(bx), int(by), int(bw), int(bh)],
        "area": round(area, 1),
    }
