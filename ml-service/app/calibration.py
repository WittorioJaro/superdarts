"""Automatic OpenCV dartboard calibration (no manual finger tapping)."""

from __future__ import annotations

import math
from typing import Any

import cv2
import numpy as np

from .board import BOARD_ORDER, RINGS


def _red_green_mask(bgr: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    # Red wraps around hue 0/180; keep saturation/value generous for varied room lighting.
    red1 = cv2.inRange(hsv, np.array([0, 55, 40]), np.array([12, 255, 255]))
    red2 = cv2.inRange(hsv, np.array([165, 55, 40]), np.array([180, 255, 255]))
    red = cv2.bitwise_or(red1, red2)
    green = cv2.inRange(hsv, np.array([35, 45, 35]), np.array([98, 255, 255]))

    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    red = cv2.morphologyEx(red, cv2.MORPH_OPEN, kernel)
    green = cv2.morphologyEx(green, cv2.MORPH_OPEN, kernel)
    return red, green


def _ellipse_homography(
    cx: float,
    cy: float,
    rx: float,
    ry: float,
    ellipse_angle_deg: float,
    board_rotation_deg: float,
) -> np.ndarray:
    """
    Build a 3x3 homography H mapping canonical board coordinates (u, v) on the unit circle
    to image pixel coordinates (x, y).
    """
    ea = math.radians(ellipse_angle_deg)
    cos_e, sin_e = math.cos(ea), math.sin(ea)
    ba = math.radians(board_rotation_deg)
    cos_b, sin_b = math.cos(ba), math.sin(ba)

    # First rotate canonical (u, v) by board_rotation_deg, then scale into ellipse axes and rotate/translate.
    rot_board = np.array(
        [[cos_b, -sin_b, 0.0], [sin_b, cos_b, 0.0], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    ell = np.array(
        [
            [rx * cos_e, -ry * sin_e, cx],
            [rx * sin_e, ry * cos_e, cy],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    return ell @ rot_board


def _refine_rotation(
    bgr: np.ndarray,
    red_mask: np.ndarray,
    green_mask: np.ndarray,
    cx: float,
    cy: float,
    rx: float,
    ry: float,
    ellipse_angle_deg: float,
) -> tuple[float, float]:
    """
    Sample the double & treble rings around 360 degrees to lock the 18-degree sector
    phase and identify which alternating red/green ring aligns with segment 20 at top.
    Returns (board_rotation_deg, angular_confidence).
    """
    h, w = bgr.shape[:2]
    H0 = _ellipse_homography(cx, cy, rx, ry, ellipse_angle_deg, 0.0)
    n_bins = 360
    red_score = np.zeros(n_bins, dtype=np.float64)
    green_score = np.zeros(n_bins, dtype=np.float64)

    sample_radii = [
        0.5 * (RINGS["double_in"] + RINGS["double_out"]),
        0.5 * (RINGS["treble_in"] + RINGS["treble_out"]),
    ]

    for deg in range(n_bins):
        rad = math.radians(deg)
        u_dir, v_dir = math.sin(rad), -math.cos(rad)
        for r in sample_radii:
            pt = H0 @ np.array([r * u_dir, r * v_dir, 1.0])
            x, y = int(round(pt[0] / pt[2])), int(round(pt[1] / pt[2]))
            if 0 <= x < w and 0 <= y < h:
                if red_mask[y, x] > 0:
                    red_score[deg] += 1.0
                if green_mask[y, x] > 0:
                    green_score[deg] += 1.0

    # Signed signal: +1 in red beds (20, 18, 13, ...), -1 in green beds (1, 4, 6, ...).
    signal = red_score - green_score
    # Correlate against a 20-sector alternating square wave (period 36 deg, 20 is red at 0 deg).
    best_shift = 0.0
    best_corr = -1e9
    angles = np.arange(n_bins, dtype=np.float64)
    for shift_tenth in range(-180, 180):
        shift = shift_tenth * 0.1
        # Sector 0 (20) spans [-9, +9] -> even sectors are red (+1), odd sectors are green (-1).
        shifted = (angles - shift + 9.0) % 360.0
        sector = (shifted // 18.0).astype(int)
        template = np.where(sector % 2 == 0, 1.0, -1.0)
        corr = float(np.dot(signal, template))
        if corr > best_corr:
            best_corr = corr
            best_shift = shift

    max_possible = float(np.sum(np.abs(signal)))
    ang_conf = max(0.0, best_corr / max_possible) if max_possible > 10.0 else 0.0
    return best_shift, ang_conf


def build_wireframe(H: np.ndarray, width: int, height: int) -> dict[str, Any]:
    """Generate normalized [0..1] SVG overlay coordinates for rings, wires, and the 20 marker."""
    w = max(1, width)
    h = max(1, height)

    def project(u: float, v: float) -> list[float]:
        pt = H @ np.array([u, v, 1.0], dtype=np.float64)
        px = float(pt[0] / pt[2]) / w
        py = float(pt[1] / pt[2]) / h
        return [round(px, 5), round(py, 5)]

    def ring_poly(radius: float, steps: int = 72) -> list[list[float]]:
        pts = []
        for i in range(steps):
            a = 2.0 * math.pi * i / steps
            pts.append(project(radius * math.sin(a), -radius * math.cos(a)))
        return pts

    rings = {
        "double_out": ring_poly(RINGS["double_out"]),
        "double_in": ring_poly(RINGS["double_in"]),
        "treble_out": ring_poly(RINGS["treble_out"]),
        "treble_in": ring_poly(RINGS["treble_in"]),
        "outer_bull": ring_poly(RINGS["outer_bull"], 36),
        "bull": ring_poly(RINGS["bull"], 24),
    }

    spokes = []
    for i in range(20):
        a = math.radians(i * 18.0 - 9.0)
        p0 = project(RINGS["outer_bull"] * math.sin(a), -RINGS["outer_bull"] * math.cos(a))
        p1 = project(RINGS["double_out"] * math.sin(a), -RINGS["double_out"] * math.cos(a))
        spokes.append([p0, p1])

    labels = []
    for idx, num in enumerate(BOARD_ORDER):
        a = math.radians(idx * 18.0)
        pos = project(1.11 * math.sin(a), -1.11 * math.cos(a))
        labels.append({"n": num, "pos": pos})

    return {
        "width": w,
        "height": h,
        "rings": rings,
        "spokes": spokes,
        "labels": labels,
        "center": project(0.0, 0.0),
    }


def calibrate_board(bgr: np.ndarray) -> dict[str, Any]:
    """
    Automatically locate the dartboard in an empty-board BGR image and compute
    its canonical homography and overlay wireframe.
    """
    h, w = bgr.shape[:2]
    red, green = _red_green_mask(bgr)
    combined = cv2.bitwise_or(red, green)

    # Close small wire gaps so the outer double ring forms a solid outer contour/hull.
    k_size = max(5, int(min(h, w) * 0.015) | 1)
    close_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_size, k_size))
    closed = cv2.morphologyEx(combined, cv2.MORPH_CLOSE, close_kernel)

    # Find points belonging to the double/treble rings (filtering tiny noisy specks).
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    min_area = (h * w) * 0.00025
    ring_pts_list = [c for c in contours if cv2.contourArea(c) >= min_area]

    fallback = False
    if ring_pts_list:
        all_pts = np.vstack(ring_pts_list)
        hull = cv2.convexHull(all_pts)
    else:
        hull = np.empty((0, 1, 2), dtype=np.int32)

    if len(hull) >= 5:
        (cx, cy), (ma, MA), angle = cv2.fitEllipse(hull)
        # cv2.fitEllipse returns full axis lengths (width, height) and angle in [0, 180).
        # Normalize angle into [-45, 45) (swapping rx/ry when rotating by 90 deg) so
        # canonical +u always points right and canonical -v (segment 20) always points UP.
        rx, ry = ma / 2.0, MA / 2.0
        if angle >= 135.0:
            angle -= 180.0
        elif angle >= 45.0:
            angle -= 90.0
            rx, ry = ry, rx
        # Sanity-check ellipse size and aspect ratio (reject wildly degenerate fits).
        min_r = min(h, w) * 0.14
        max_r = max(h, w) * 0.65
        aspect = max(rx, ry) / max(min(rx, ry), 1.0)
        if rx < min_r or ry < min_r or rx > max_r or ry > max_r or aspect > 2.2:
            fallback = True
    else:
        fallback = True

    if fallback:
        cx, cy = w / 2.0, h / 2.0
        r_est = min(h, w) * 0.38
        rx, ry, angle = r_est, r_est, 0.0
        board_rot = 0.0
        confidence = 0.15
    else:
        board_rot, ang_conf = _refine_rotation(bgr, red, green, cx, cy, rx, ry, angle)
        # Compute ring coverage score: fraction of expected double+treble samples hitting red/green.
        H_test = _ellipse_homography(cx, cy, rx, ry, angle, board_rot)
        hits = 0
        total = 0
        for deg in range(0, 360, 4):
            rad = math.radians(deg)
            for r in (0.5 * (RINGS["double_in"] + RINGS["double_out"]), 0.5 * (RINGS["treble_in"] + RINGS["treble_out"])):
                pt = H_test @ np.array([r * math.sin(rad), -r * math.cos(rad), 1.0])
                px, py = int(round(pt[0] / pt[2])), int(round(pt[1] / pt[2]))
                total += 1
                if 0 <= px < w and 0 <= py < h and combined[py, px] > 0:
                    hits += 1
        ring_cov = hits / max(total, 1)
        confidence = round(min(0.99, max(0.2, 0.55 * ring_cov + 0.45 * ang_conf)), 3)

    H = _ellipse_homography(cx, cy, rx, ry, angle, board_rot)
    H_inv = np.linalg.inv(H)

    return {
        "method": "fallback" if fallback else "opencv_auto",
        "confidence": confidence,
        "width": w,
        "height": h,
        "ellipse": {
            "cx": round(float(cx), 2),
            "cy": round(float(cy), 2),
            "rx": round(float(rx), 2),
            "ry": round(float(ry), 2),
            "angle": round(float(angle), 2),
            "board_rotation": round(float(board_rot), 2),
        },
        "homography": H.tolist(),
        "homography_inv": H_inv.tolist(),
        "wireframe": build_wireframe(H, w, h),
    }


def rotate_calibration(cal: dict[str, Any], sector_steps: int) -> dict[str, Any]:
    """Rotate an existing calibration by N x 18 degrees (e.g. if 20 wasn't straight up)."""
    ell = cal.get("ellipse")
    if not ell:
        return cal
    next_rot = (float(ell["board_rotation"]) + sector_steps * 18.0) % 360.0
    if next_rot > 180.0:
        next_rot -= 360.0
    H = _ellipse_homography(
        float(ell["cx"]),
        float(ell["cy"]),
        float(ell["rx"]),
        float(ell["ry"]),
        float(ell["angle"]),
        next_rot,
    )
    H_inv = np.linalg.inv(H)
    updated = {
        **cal,
        "ellipse": {**ell, "board_rotation": round(next_rot, 2)},
        "homography": H.tolist(),
        "homography_inv": H_inv.tolist(),
        "wireframe": build_wireframe(H, int(cal["width"]), int(cal["height"])),
    }
    return updated


def pixel_to_canonical(x: float, y: float, cal: dict[str, Any]) -> tuple[float, float] | None:
    H_inv_list = cal.get("homography_inv")
    if not H_inv_list:
        return None
    H_inv = np.asarray(H_inv_list, dtype=np.float64)
    pt = H_inv @ np.array([x, y, 1.0], dtype=np.float64)
    if abs(pt[2]) < 1e-9:
        return None
    return (float(pt[0] / pt[2]), float(pt[1] / pt[2]))
