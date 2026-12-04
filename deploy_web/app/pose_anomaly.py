"""Modulo de anomalia postural solo tren superior (sin pies ni piernas)."""

from __future__ import annotations

from collections import deque
import json
import pickle
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn


KP_NOSE = 0
KP_L_SHOULDER, KP_R_SHOULDER = 5, 6
KP_L_ELBOW, KP_R_ELBOW = 7, 8
KP_L_WRIST, KP_R_WRIST = 9, 10
UPPER_IDXS = (KP_L_SHOULDER, KP_R_SHOULDER, KP_L_ELBOW, KP_R_ELBOW, KP_L_WRIST, KP_R_WRIST)


def extract_upper_body_features(
    bbox: tuple[float, float, float, float] | list[float], kps: np.ndarray
) -> np.ndarray:
    x1, y1, x2, y2 = [float(v) for v in bbox]
    bw = max(1.0, abs(x2 - x1))

    kps = np.asarray(kps, dtype=np.float32)
    coords = kps[:, :2]
    confs = kps[:, 2]

    has_ls = confs[KP_L_SHOULDER] > 0.15
    has_rs = confs[KP_R_SHOULDER] > 0.15
    if has_ls and has_rs:
        shoulder_center = 0.5 * (coords[KP_L_SHOULDER] + coords[KP_R_SHOULDER])
        shoulder_w = float(np.linalg.norm(coords[KP_L_SHOULDER] - coords[KP_R_SHOULDER]))
        scale = max(shoulder_w, 0.25 * bw, 12.0)
    else:
        valid_up = [coords[i] for i in UPPER_IDXS if confs[i] > 0.15]
        shoulder_center = (
            np.mean(valid_up, axis=0)
            if valid_up
            else np.array([(x1 + x2) * 0.5, y1 + 0.3 * max(1.0, abs(y2 - y1))], dtype=np.float32)
        )
        scale = max(0.45 * bw, 12.0)

    lw_rel = (coords[KP_L_WRIST] - shoulder_center) / scale if confs[KP_L_WRIST] > 0.12 else np.zeros(2, dtype=np.float32)
    rw_rel = (coords[KP_R_WRIST] - shoulder_center) / scale if confs[KP_R_WRIST] > 0.12 else np.zeros(2, dtype=np.float32)
    le_rel = (coords[KP_L_ELBOW] - shoulder_center) / scale if confs[KP_L_ELBOW] > 0.12 else np.zeros(2, dtype=np.float32)
    re_rel = (coords[KP_R_ELBOW] - shoulder_center) / scale if confs[KP_R_ELBOW] > 0.12 else np.zeros(2, dtype=np.float32)

    lw_dist = float(np.linalg.norm(lw_rel))
    rw_dist = float(np.linalg.norm(rw_rel))
    le_dist = float(np.linalg.norm(le_rel))
    re_dist = float(np.linalg.norm(re_rel))
    wrists_sep = (
        float(np.linalg.norm(lw_rel - rw_rel))
        if (confs[KP_L_WRIST] > 0.12 and confs[KP_R_WRIST] > 0.12)
        else 0.0
    )
    nose_dy = float((coords[KP_NOSE, 1] - shoulder_center[1]) / scale) if confs[KP_NOSE] > 0.15 else -0.45

    lw_conf = float(confs[KP_L_WRIST])
    rw_conf = float(confs[KP_R_WRIST])
    arm_confs = np.array([confs[i] for i in (KP_L_ELBOW, KP_R_ELBOW, KP_L_WRIST, KP_R_WRIST)], dtype=np.float32)
    arm_conf_mean = float(np.mean(arm_confs))
    wrist_asym_dist = abs(lw_dist - rw_dist)
    wrist_asym_conf = abs(lw_conf - rw_conf)
    min_wrist_chest = min(lw_dist, rw_dist)

    return np.clip(
        np.array(
            [
                lw_rel[0], lw_rel[1], rw_rel[0], rw_rel[1],
                lw_dist, rw_dist, le_dist, re_dist,
                wrists_sep, nose_dy,
                lw_conf, rw_conf, arm_conf_mean,
                wrist_asym_dist, wrist_asym_conf, min_wrist_chest,
            ],
            dtype=np.float32,
        ),
        -6.0,
        6.0,
    )


class PoseTemporalAutoencoder(nn.Module):
    def __init__(self, input_dim: int = 96, latent_dim: int = 16):
        super().__init__()
        self.encoder = nn.Sequential(
            nn.Linear(input_dim, 96),
            nn.LayerNorm(96),
            nn.GELU(),
            nn.Dropout(0.15),
            nn.Linear(96, 48),
            nn.LayerNorm(48),
            nn.GELU(),
            nn.Linear(48, latent_dim),
        )
        self.decoder = nn.Sequential(
            nn.Linear(latent_dim, 48),
            nn.LayerNorm(48),
            nn.GELU(),
            nn.Linear(48, 96),
            nn.LayerNorm(96),
            nn.GELU(),
            nn.Linear(96, input_dim),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.decoder(self.encoder(x))


class LivePoseAnomalyScorer:
    def __init__(
        self,
        model_dir: Path | str,
        device: str = "cuda:0",
        min_frames: int = 10,
        ema_alpha: float = 0.20,
        sensitivity: float = 0.55,
    ) -> None:
        self.model_dir = Path(model_dir)
        self.device = torch.device(device if torch.cuda.is_available() or device == "cpu" else "cpu")
        self.min_frames = min_frames
        self.ema_alpha = ema_alpha
        self.sensitivity = float(np.clip(sensitivity, 0.2, 1.0))

        ckpt = torch.load(self.model_dir / "autoencoder.pt", map_location=self.device, weights_only=True)
        self.window_size = int(ckpt.get("window_size", 24))
        self.model = PoseTemporalAutoencoder(
            input_dim=int(ckpt["input_dim"]),
            latent_dim=int(ckpt.get("latent_dim", 16)),
        ).to(self.device)
        self.model.load_state_dict(ckpt["model_state_dict"])
        self.model.eval()

        with open(self.model_dir / "preprocessor.pkl", "rb") as f:
            self.preprocessor = pickle.load(f)

        self.p95 = float(ckpt.get("train_err_p95", 0.02))
        self.p98 = float(ckpt.get("train_err_p98", 0.03))
        metrics_path = self.model_dir / "metrics.json"
        if metrics_path.exists():
            with open(metrics_path, "r", encoding="utf-8") as f:
                pcts = json.load(f).get("train_err_percentiles", {})
            self.p95 = float(pcts.get("p95", self.p95))
            self.p98 = float(pcts.get("p98", self.p98))

        self.histories: dict[int, deque[tuple[int, np.ndarray]]] = {}
        self.ema_scores: dict[int, float] = {}

    @torch.no_grad()
    def update(
        self,
        person_id: int,
        frame_idx: int,
        bbox: tuple[float, float, float, float],
        kps: np.ndarray,
    ) -> tuple[float, float]:
        kps_arr = np.asarray(kps, dtype=np.float32)
        visible_upper = sum(1 for i in (KP_L_SHOULDER, KP_R_SHOULDER, KP_L_ELBOW, KP_R_ELBOW) if kps_arr[i, 2] > 0.2)
        if visible_upper < 2:
            prev = self.ema_scores.get(person_id, 0.0) * 0.9
            self.ema_scores[person_id] = prev
            return 0.0, prev

        feat = extract_upper_body_features(bbox, kps_arr)
        hist = self.histories.setdefault(person_id, deque(maxlen=self.window_size))
        hist.append((frame_idx, feat))
        if len(hist) < self.min_frames:
            return 0.0, 0.0

        frames = np.array([h[0] for h in hist], dtype=np.float32)
        feats = np.stack([h[1] for h in hist], axis=0)
        dt = np.maximum(1.0, np.diff(frames))[:, None]
        vel = np.vstack([np.zeros((1, feats.shape[1]), dtype=np.float32), np.diff(feats, axis=0) / dt])
        w_vel = np.abs(vel)

        vec = np.concatenate(
            [feats.mean(0), feats.std(0), feats.min(0), feats.max(0), w_vel.mean(0), w_vel.max(0)]
        )[None, :]
        x_norm = np.clip(self.preprocessor.transform(vec), -8.0, 8.0).astype(np.float32)
        xt = torch.from_numpy(x_norm).to(self.device)
        raw_mse = float(torch.mean((self.model(xt) - xt) ** 2).item())

        center = max(self.p98 * (2.6 - self.sensitivity), 0.12)
        scale = max(self.p95 * 1.8, 0.08)
        z = np.clip((raw_mse - center) / scale, -8.0, 8.0)
        prob = float(1.0 / (1.0 + np.exp(-z))) * (0.55 + 0.45 * self.sensitivity)

        prev = self.ema_scores.get(person_id, prob)
        smoothed = self.ema_alpha * prob + (1.0 - self.ema_alpha) * prev
        self.ema_scores[person_id] = smoothed
        return raw_mse, smoothed
