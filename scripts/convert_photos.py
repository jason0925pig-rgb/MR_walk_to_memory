"""Batch-convert photos in ./pictures into 250k (light) and 500k (high) SPZ scenes.

Uses Apple ML Sharp on CUDA once per photo, detects primary foreground people
once per photo, and applies spatially-stratified pruning + local coverage-scale
compensation + border-alpha feathering (without blackening RGB edges, so
scenes stay spotless against bright MR passthrough backgrounds).
"""
from __future__ import annotations

import json
import math
import os
import shutil
import sys
import time
from pathlib import Path

import cv2
import numpy as np
from scipy import ndimage

ROOT = Path(__file__).resolve().parent.parent
TOOLCHAIN_TORCH_CACHE = ROOT.parent / "_toolchain" / "cache" / "torch"
if TOOLCHAIN_TORCH_CACHE.exists():
    os.environ.setdefault("TORCH_HOME", str(TOOLCHAIN_TORCH_CACHE))

WIM_PIPELINE_DIR = ROOT / "tools" / "walk-into-memory" / "pipeline"
sys.path.insert(0, str(WIM_PIPELINE_DIR))

from wim import edges, level, mask, pipeline, plyio, spz  # noqa: E402


PICTURES_DIR = ROOT / "pictures"
SHARP_PLY_DIR = ROOT / "build" / "sharp_ply"
WEB_PUBLIC_DIR = ROOT / "web" / "public"
SCENES_LIGHT_DIR = WEB_PUBLIC_DIR / "scenes" / "light"
SCENES_HIGH_DIR = WEB_PUBLIC_DIR / "scenes" / "high"
WEB_PICTURES_DIR = WEB_PUBLIC_DIR / "pictures"

PHOTO_METADATA = {
    "beach_in_spain": {
        "title": "Beach in Spain",
        "subtitle": "西班牙海滩 · 阳光与海浪",
        "water_box": (-1.0, 1.0, 0.25, 0.95),
    },
    "paris": {
        "title": "Paris",
        "subtitle": "巴黎记忆 · 街景与人物",
        "water_box": None,
    },
    "seven_sister": {
        "title": "Seven Sisters",
        "subtitle": "七姐妹白崖 · 海风与草坡",
        "water_box": (-1.0, 1.0, 0.45, 0.95),
    },
    "Red_car": {
        "title": "Red Car",
        "subtitle": "红色敞篷车 · 草地与蓝天",
        "water_box": None,
        # 玻璃膜清理（方案 A）已按用户要求关闭：保留 ml-sharp 原生挡风玻璃结果（v16 效果）。
        # 如需重新启用，把挡风玻璃多边形的像素坐标填回 glass_polygons 即可：
        # [[(1722, 1090), (2172, 1034), (2142, 1292), (1630, 1312)]]
        "glass_polygons": None,
    },
}

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic"}


def find_checkpoint() -> Path:
    candidates = [
        TOOLCHAIN_TORCH_CACHE / "hub" / "checkpoints" / "sharp_2572gikvuh.pt",
        Path(os.environ.get("TORCH_HOME", "")) / "hub" / "checkpoints" / "sharp_2572gikvuh.pt",
        Path.home() / ".cache" / "torch" / "hub" / "checkpoints" / "sharp_2572gikvuh.pt",
    ]
    for ckpt in candidates:
        if ckpt.exists():
            return ckpt
    raise FileNotFoundError(f"Expected ML Sharp checkpoint in {candidates[0]} or TORCH_HOME")


def run_sharp_predict(photos: list[Path]) -> None:
    SHARP_PLY_DIR.mkdir(parents=True, exist_ok=True)
    missing = [p for p in photos if not (SHARP_PLY_DIR / f"{p.stem}.ply").exists()]
    if not missing:
        print("[sharp] All PLY files already exist, skipping prediction.")
        return

    import torch
    from sharp.cli.predict import predict_image
    from sharp.models import PredictorParams, create_predictor
    from sharp.utils import io as sharp_io
    from sharp.utils.gaussians import save_ply

    device = "cuda" if torch.cuda.is_available() else "cpu"
    ckpt = find_checkpoint()
    print(f"[sharp] Loading {ckpt.name} on {device}...")
    state_dict = torch.load(ckpt, map_location="cpu", weights_only=True)
    predictor = create_predictor(PredictorParams())
    predictor.load_state_dict(state_dict)
    predictor.eval()
    predictor.to(device)

    for p in missing:
        t0 = time.time()
        print(f"[sharp] Predicting {p.name}...")
        image, _, f_px = sharp_io.load_rgb(p)
        height, width = image.shape[:2]
        gaussians = predict_image(predictor, image, f_px, torch.device(device))
        out_ply = SHARP_PLY_DIR / f"{p.stem}.ply"
        save_ply(gaussians, f_px, (height, width), out_ply)
        print(f"[sharp] Saved {out_ply.name} in {time.time() - t0:.1f}s")


def foreground_person_mask(photo_rgb, score=0.65):
    """Detect only primary foreground people so distant tiny crowds do not exhaust pruning budget."""
    import numpy as np
    import torch
    from torchvision.models.detection import MaskRCNN_ResNet50_FPN_Weights, maskrcnn_resnet50_fpn

    model = maskrcnn_resnet50_fpn(weights=MaskRCNN_ResNet50_FPN_Weights.DEFAULT).eval()
    x = torch.from_numpy(photo_rgb).permute(2, 0, 1).float()
    with torch.no_grad():
        out = model([x])[0]
    keep = (out["labels"] == 1) & (out["scores"] >= score)
    if keep.sum() == 0:
        return np.zeros(photo_rgb.shape[:2], bool)

    masks = (out["masks"][keep, 0] > 0.5).numpy()
    areas = masks.reshape(len(masks), -1).sum(axis=1)
    min_area = max(0.20 * float(areas.max()), 0.015 * photo_rgb.shape[0] * photo_rgb.shape[1])
    selected = masks[areas >= min_area]
    if len(selected) == 0:
        selected = masks[areas == areas.max()]
    return selected.any(axis=0)


def _stratified_select(
    ids: np.ndarray,
    cell_id: np.ndarray,
    scores: np.ndarray,
    budget: int,
) -> np.ndarray:
    """Select up to `budget` indices while preserving uniform coverage across 2D image cells."""
    if len(ids) <= budget:
        return ids
    order = np.lexsort((-scores[ids], cell_id[ids]))
    sorted_cells = cell_id[ids[order]]
    changes = np.flatnonzero(np.r_[True, sorted_cells[1:] != sorted_cells[:-1], True])
    counts = np.diff(changes)
    ranks = np.empty(len(order), dtype=np.float64)
    for start, cnt in zip(changes[:-1], counts):
        ranks[start : start + cnt] = np.arange(cnt, dtype=np.float64) / max(cnt, 1)
    key = ranks - 0.08 * scores[ids[order]]
    chosen = np.argsort(key)[:budget]
    return ids[order[chosen]]


def process_mr_clean(
    scene: plyio.SplatScene,
    person_mask: np.ndarray,
    photo_rgb: np.ndarray,
    target_points: int,
    is_light: bool,
    water_box: tuple[float, float, float, float] | None,
    glass_polygons: list | None = None,
) -> tuple[np.ndarray, dict, dict]:
    """Prune, level, and compensate scales without leaving pinholes or blackened borders."""
    t0 = time.time()
    v = scene.vertex.copy()
    K, (W, H) = scene.K, scene.size
    proj = pipeline._Projector(K, (W, H))
    xyz = plyio.positions(v)
    z, u, vv = proj(xyz)
    a0 = plyio.sigmoid(v["opacity"].astype(np.float64))

    inimg = (z > 0.05) & (u >= 0) & (u < W) & (vv >= 0) & (vv < H)
    px = np.clip(u, 0, W - 1).astype(int)
    py = np.clip(vv, 0, H - 1).astype(int)

    # Glass cleanup ("方案 A"): ML Sharp turns windshield reflections into far-away floaters (tens of metres)
    # mixed with smeared through-glass interior layers, which look like fog when you walk into the scene.
    # Fix: drop every predicted splat inside the glass polygon and replace the pane with a clean, photo-textured
    # "membrane" — a smooth depth surface fitted through the solid frame/cowl splats around the polygon, so the
    # pane stays welded to the car body while showing the exact original pixels (reflections + interior as shot).
    glass_killed = 0
    glass_gb = np.zeros(0, dtype=v.dtype)
    glass_mask = np.zeros((H, W), np.uint8)
    if glass_polygons:
        for poly in glass_polygons:
            cv2.fillPoly(glass_mask, [np.asarray(poly, np.int32)], 1)
        ring = (cv2.dilate(glass_mask, np.ones((61, 61), np.uint8)) > 0) & (glass_mask == 0)
        rs = ring[py, px] & inimg & (a0 > 0.25) & (z > 3.0) & (z < 12.0)
        if int(rs.sum()) >= 200:
            gx, gy, gz = px[rs] / W, py[rs] / H, z[rs]

            def _gfeat(x, y):
                return np.stack([np.ones_like(x), x, y, x * x, x * y, y * y], 1)

            gA = _gfeat(gx, gy)
            gkeep = np.ones(len(gz), bool)
            gcoef = None
            for _ in range(6):
                gcoef, *_ = np.linalg.lstsq(gA[gkeep], gz[gkeep], rcond=None)
                gr = gz - gA @ gcoef
                gmed, gsd = float(np.median(gr[gkeep])), float(np.std(gr[gkeep]))
                gkeep = np.abs(gr - gmed) < 2.0 * gsd
            zlo, zhi = (float(t) for t in np.percentile(gz[gkeep], [1, 99]))

            def glass_depth(x, y):
                return np.clip(_gfeat(x / W, y / H) @ gcoef, zlo, zhi)

            kill = inimg & (glass_mask[py, px] > 0) & (a0 > 0.02)
            v["opacity"][kill] = plyio.logit(np.full(int(kill.sum()), 5e-4))
            glass_killed = int(kill.sum())

            sp = 3
            yy, xx = np.mgrid[sp // 2 : H : sp, sp // 2 : W : sp]
            sel = glass_mask[yy, xx] > 0
            xs, ys = xx[sel], yy[sel]
            dep = glass_depth(xs, ys)
            rays = np.column_stack(
                [(xs - K[0, 2]) / K[0, 0], (ys - K[1, 2]) / K[1, 1], np.ones(len(xs))]
            )
            pts = rays * dep[:, None]
            glass_gb = np.zeros(len(pts), dtype=v.dtype)
            for i, name in enumerate("xyz"):
                glass_gb[name] = pts[:, i].astype(np.float32)
            col = photo_rgb[ys, xs]
            for i in range(3):
                glass_gb[f"f_dc_{i}"] = ((col[:, i] - 0.5) / plyio.C0).astype(np.float32)
            glass_gb["opacity"] = plyio.logit(np.full(len(glass_gb), 0.94))
            std = 0.62 * sp * dep / K[0, 0]
            glass_gb["scale_0"] = np.log(std).astype(np.float32)
            glass_gb["scale_1"] = np.log(std).astype(np.float32)
            glass_gb["scale_2"] = np.log(std * 0.35).astype(np.float32)
            glass_gb["rot_0"] = 1.0
            print(
                f"[glass] killed {glass_killed} splats inside polygon, membrane backplate {len(glass_gb)} splats, "
                f"depth range [{zlo:.2f}, {zhi:.2f}] m, ring fit resid {gsd:.3f} m"
            )

    core = inimg & person_mask[py, px] & (a0 > 0.3)
    has_person = core.sum() >= 50
    if has_person:
        pm = cv2.dilate(person_mask.astype(np.uint8), np.ones((11, 11), np.uint8)) > 0
        sd = float(np.median(z[core]))
        band_lo = float(np.percentile(z[core], 2)) - 0.4
        band_hi = float(np.percentile(z[core], 90)) + 0.6
        prot = inimg & pm[py, px] & (z > band_lo) & (z < band_hi)
    else:
        sd = float(np.median(z[inimg & (a0 > 0.3)])) if (inimg & (a0 > 0.3)).any() else 3.0
        band_hi = np.inf
        prot = np.zeros(len(v), bool)

    # Anti-streak needle shortening
    S = plyio.scales(v)
    Rq = plyio.quat_to_mat(plyio.quats(v))
    li = np.argmax(S, 1)
    axis = Rq[np.arange(len(S)), :, li]
    ray = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-9)
    cosr = np.abs((axis * ray).sum(1))
    Ss = np.sort(S, 1)
    ratio = Ss[:, 2] / np.maximum(Ss[:, 1], 1e-9)
    cap = np.where(prot, 6.0, 3.0)
    hit = inimg & (cosr > 0.8) & (ratio > cap)
    for k in range(3):
        m = hit & (li == k)
        v[f"scale_{k}"][m] = np.log(Ss[m, 1] * cap[m]).astype(np.float32)

    # Backplate behind person (prevents parallax holes behind foreground subjects)
    nb = np.zeros(0, dtype=v.dtype)
    behind = np.zeros(len(v), bool)
    if has_person:
        grow = int(0.02 * W) | 1
        fill_mask = cv2.dilate(
            person_mask.astype(np.uint8),
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (grow, grow)),
        )
        inp = (
            cv2.inpaint((photo_rgb * 255).astype(np.uint8), fill_mask, 9, cv2.INPAINT_TELEA).astype(
                np.float32
            )
            / 255
        )
        band = cv2.erode(person_mask.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
        exk = int(0.07 * W) | 1
        excl = (
            cv2.dilate(
                person_mask.astype(np.uint8),
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (exk, exk)),
            )
            > 0
        )
        h2, w2 = H // 2, W // 2
        okb = inimg & ~prot & (a0 > 0.3)
        pix = (
            np.clip(vv[okb] // 2, 0, h2 - 1).astype(int) * w2
            + np.clip(u[okb] // 2, 0, w2 - 1).astype(int)
        )
        front = np.full(h2 * w2, np.inf, np.float32)
        np.minimum.at(front, pix, z[okb].astype(np.float32))
        front = front.reshape(h2, w2)
        unknown = ~np.isfinite(front) | (
            cv2.resize(excl.astype(np.uint8), (w2, h2), interpolation=cv2.INTER_NEAREST) > 0
        )
        if (~unknown).any():
            _, ind = ndimage.distance_transform_edt(unknown, return_indices=True)
            bg = front[ind[0], ind[1]]
        else:
            bg = np.full((h2, w2), sd + 1.0, np.float32)
        bg = ndimage.maximum_filter(ndimage.median_filter(bg, 5), 11)
        bg = cv2.resize(bg, (W, H), interpolation=cv2.INTER_LINEAR)
        sp = 4
        yy, xx = np.mgrid[sp // 2 : H : sp, sp // 2 : W : sp]
        sel = band[yy, xx]
        xs, ys = xx[sel], yy[sel]
        dep = np.maximum(bg[ys, xs] * 1.03, sd + 0.5)
        rays = np.column_stack(
            [(xs - K[0, 2]) / K[0, 0], (ys - K[1, 2]) / K[1, 1], np.ones(len(xs))]
        )
        pts = rays * dep[:, None]
        nb = np.zeros(len(pts), dtype=v.dtype)
        for i, name in enumerate("xyz"):
            nb[name] = pts[:, i].astype(np.float32)
        col = inp[ys, xs]
        for i in range(3):
            nb[f"f_dc_{i}"] = ((col[:, i] - 0.5) / plyio.C0).astype(np.float32)
        nb["opacity"] = plyio.logit(np.full(len(nb), 0.92))
        std = 0.62 * sp * dep / K[0, 0]
        nb["scale_0"] = np.log(std).astype(np.float32)
        nb["scale_1"] = np.log(std).astype(np.float32)
        nb["scale_2"] = np.log(std * 0.22).astype(np.float32)
        nb["rot_0"] = 1.0
        bk = int(0.03 * W) | 1
        bdil = (
            cv2.dilate(
                person_mask.astype(np.uint8),
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (bk, bk)),
            )
            > 0
        )
        behind = inimg & bdil[py, px] & (z >= band_hi) & ~prot

    n_in = int(inimg.sum())
    v = np.concatenate([v[inimg], nb, glass_gb])
    prot = np.concatenate([prot[inimg], np.zeros(len(nb) + len(glass_gb), bool)])
    backp = np.concatenate([behind[inimg], np.ones(len(nb), bool), np.zeros(len(glass_gb), bool)])
    glassp = np.concatenate(
        [np.zeros(n_in, bool), np.zeros(len(nb), bool), np.ones(len(glass_gb), bool)]
    )
    xyz = plyio.positions(v)
    z, u, vv = proj(xyz)
    N = len(v)

    # Gravity floor levelling
    cand = (
        (vv > 0.55 * H)
        & (plyio.sigmoid(v["opacity"].astype(np.float64)) > 0.5)
        & (z < 15)
        & ~prot
        & ~backp
        & ~glassp
    )
    if has_person:
        cand &= ~person_mask[
            np.clip(vv, 0, H - 1).astype(int), np.clip(u, 0, W - 1).astype(int)
        ]
    floor = level.fit_floor(xyz, cand)
    L, cam_h = np.eye(3), 1.5
    if floor is not None:
        n, measured = floor
        L = level.rotation_between(n, np.array([0.0, 1.0, 0.0]))
        cam_h = measured
    qL = plyio.mat_to_quat(L)
    xyz_l = xyz @ L.T
    q_l = plyio.quat_mul(qL, plyio.quats(v))

    a = plyio.sigmoid(v["opacity"].astype(np.float64))
    eg = edges.border(u / W, vv / H)
    valid = ((a > 0.03) & (eg > 0.02)) | prot | backp

    # Spatially-stratified selection on 64x64 grid cells
    GX, GY = 64, 64
    cell_u = np.clip((u / W * GX).astype(int), 0, GX - 1)
    cell_v = np.clip((vv / H * GY).astype(int), 0, GY - 1)
    cell_id = cell_v * GX + cell_u

    S_now = plyio.scales(v)
    px_rad = np.clip(S_now.max(1) * K[0, 0] / np.maximum(z, 0.1), 0.4, 8.0)
    score = a * np.sqrt(px_rad)

    prot_valid_ids = np.where(valid & prot)[0]
    backp_valid_ids = np.where(valid & backp & ~prot)[0]
    glassp_valid_ids = np.where(valid & glassp & ~prot)[0]
    bg_ids = np.where(valid & ~prot & ~backp & ~glassp)[0]

    # Cap person splats cleanly at <= 42% of budget so background always stays dense
    prot_cap = int(target_points * 0.42)
    chosen_prot = _stratified_select(prot_valid_ids, cell_id, score, prot_cap)
    chosen_backp = backp_valid_ids
    chosen_glassp = glassp_valid_ids
    bg_budget = max(25000, target_points - len(chosen_prot) - len(chosen_backp) - len(chosen_glassp))
    chosen_bg = _stratified_select(bg_ids, cell_id, score, bg_budget)

    keep_mask = np.zeros(N, bool)
    keep_mask[chosen_prot] = True
    keep_mask[chosen_backp] = True
    keep_mask[chosen_glassp] = True
    keep_mask[chosen_bg] = True

    # Local cell density scale compensation so thinned areas never show pinholes
    before_counts = np.bincount(cell_id[valid], minlength=GX * GY).astype(np.float64)
    after_counts = np.bincount(cell_id[keep_mask], minlength=GX * GY).astype(np.float64)
    cell_boost = np.sqrt(np.clip(before_counts / np.maximum(after_counts, 1.0), 1.0, 5.5))
    boost = cell_boost[cell_id[keep_mask]]
    if is_light:
        boost = np.maximum(boost, 1.12)
    is_prot_out = prot[keep_mask]
    boost[is_prot_out] = np.minimum(boost[is_prot_out], 1.18)

    v_out = v[keep_mask].copy()
    xyz_out = xyz_l[keep_mask]
    q_out = q_l[keep_mask]
    u_out, vv_out, z_out = u[keep_mask], vv[keep_mask], z[keep_mask]
    for k in ("scale_0", "scale_1", "scale_2"):
        v_out[k] = (v_out[k] + np.log(boost)).astype(np.float32)

    # Enforce minimum screen-space footprint to prevent 1px sky/wall gaps
    S_after = plyio.scales(v_out)
    min_px = 1.55 if is_light else 1.32
    desired_min_s = min_px * np.maximum(z_out, 0.2) / K[0, 0]
    ratio_min = np.clip(desired_min_s / np.maximum(S_after.max(1), 1e-6), 1.0, 2.0)
    need_widen = ratio_min > 1.001
    if need_widen.any():
        add_log = np.log(ratio_min[need_widen]).astype(np.float32)
        for k in ("scale_0", "scale_1", "scale_2"):
            v_out[k][need_widen] += add_log

    # Soft alpha-only border feather (preserves true colors with zero black soot rim)
    eg_out = edges.border(u_out / W, vv_out / H)
    border_band = eg_out < 0.08
    if border_band.any():
        a_out = plyio.sigmoid(v_out["opacity"][border_band].astype(np.float64))
        t_edge = np.clip((eg_out[border_band] - 0.02) / 0.06, 0.0, 1.0)
        a_out *= t_edge * t_edge * (3 - 2 * t_edge)
        v_out["opacity"][border_band] = plyio.logit(np.maximum(a_out, 1e-4))

    for i, name in enumerate("xyz"):
        v_out[name] = xyz_out[:, i].astype(np.float32)
    for i in range(4):
        v_out[f"rot_{i}"] = q_out[:, i].astype(np.float32)

    opts = pipeline.Options(
        target=target_points,
        edge="hard",
        water_box=water_box,
        view_scale=0.25 if is_light else 0.30,
    )
    sidecar = pipeline.make_sidecar(
        K,
        (W, H),
        L,
        1.0,
        cam_h,
        person_mask if has_person else None,
        (sd + 1.0) if has_person else 0.0,
        opts,
    )
    stats = dict(
        input=len(scene.vertex),
        in_frame=int(inimg.sum()),
        backplate=int(len(nb)),
        glass_killed=glass_killed,
        glass_backplate=int(len(glass_gb)),
        anti_streak=int(hit.sum()),
        protected=int(is_prot_out.sum()),
        final=int(len(v_out)),
        floor_found=floor is not None,
        camera_height_m=round(cam_h, 3),
        max_boost=round(float(boost.max()), 2),
        seconds=round(time.time() - t0, 2),
    )
    return v_out, sidecar, stats


def write_outputs(out_stem: Path, vertex, sidecar: dict) -> None:
    out_stem.parent.mkdir(parents=True, exist_ok=True)
    spz_path = out_stem.with_suffix(".spz")
    json_path = out_stem.with_suffix(".json")
    spz.write(spz_path, vertex)
    json_path.write_text(json.dumps(sidecar, indent=2), encoding="utf-8")
    size_mb = spz_path.stat().st_size / (1024 * 1024)
    print(f"  -> Wrote {spz_path.name} ({len(vertex):,} splats, {size_mb:.2f} MB)")


def main() -> int:
    t_start = time.time()
    all_photos = sorted(
        p for p in PICTURES_DIR.iterdir()
        if p.is_file() and p.suffix.lower() in IMAGE_EXTS
    )
    if not all_photos:
        print(f"No photos found in {PICTURES_DIR}")
        return 1

    # Optional CLI filter: `python convert_photos.py Red_car` only (re)converts the named photo(s).
    # The manifest is always rebuilt for every picture in ./pictures.
    wanted = {a.lower() for a in sys.argv[1:] if not a.startswith("-")}
    photos = [
        p for p in all_photos
        if not wanted or p.stem.lower() in wanted or p.name.lower() in wanted
    ]
    if not photos:
        print(f"No photo matches {sorted(wanted)} in {PICTURES_DIR}")
        return 1

    WEB_PICTURES_DIR.mkdir(parents=True, exist_ok=True)
    for p in all_photos:
        shutil.copy2(p, WEB_PICTURES_DIR / p.name)

    run_sharp_predict(photos)

    for photo in photos:
        stem = photo.stem
        ply_path = SHARP_PLY_DIR / f"{stem}.ply"
        if not ply_path.exists():
            raise FileNotFoundError(f"Expected ML Sharp PLY at {ply_path}")

        print(f"\n=== Processing {photo.name} ===")
        scene = plyio.read(ply_path)
        W, H = scene.size
        photo_rgb = mask.load_photo(photo, W, H)

        meta = PHOTO_METADATA.get(stem, {})
        water_box = meta.get("water_box")
        glass_polygons = meta.get("glass_polygons")
        person_mask = None

        for tier_name, target_points, out_dir in (
            ("light", 250000, SCENES_LIGHT_DIR),
            ("high", 500000, SCENES_HIGH_DIR),
        ):
            out_stem = out_dir / stem
            if person_mask is None:
                print(f"[mask] Detecting foreground person mask ({W}x{H})...")
                person_mask = foreground_person_mask(photo_rgb)
                print(f"[mask] Foreground person pixels: {int(person_mask.sum()):,} / {W * H:,}")

            print(f"[mr-clean:{tier_name}] Target {target_points:,} Gaussians...")
            vertex, sidecar, stats = process_mr_clean(
                scene,
                person_mask=person_mask,
                photo_rgb=photo_rgb,
                target_points=target_points,
                is_light=(tier_name == "light"),
                water_box=water_box,
                glass_polygons=glass_polygons,
            )
            print(f"[mr-clean:{tier_name}] stats={stats}")
            write_outputs(out_stem, vertex, sidecar)

    manifest_items = []
    for photo in all_photos:
        meta = PHOTO_METADATA.get(photo.stem, {})
        water_box = meta.get("water_box")
        manifest_items.append({
            "id": photo.stem,
            "title": meta.get("title", photo.stem.replace("_", " ").title()),
            "subtitle": meta.get("subtitle", "3D 立体记忆空间"),
            "imageUrl": f"/pictures/{photo.name}",
            "lightSpzUrl": f"/scenes/light/{photo.stem}.spz",
            "lightJsonUrl": f"/scenes/light/{photo.stem}.json",
            "highSpzUrl": f"/scenes/high/{photo.stem}.spz",
            "highJsonUrl": f"/scenes/high/{photo.stem}.json",
            "hasLight": True,
            "hasHigh": True,
            "defaultWaterBox": list(water_box) if water_box else None,
        })

    manifest_path = WEB_PUBLIC_DIR / "scenes" / "manifest.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(
        json.dumps({"generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "photos": manifest_items}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"\nAll {len(photos)} photos converted in {time.time() - t_start:.1f}s!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
