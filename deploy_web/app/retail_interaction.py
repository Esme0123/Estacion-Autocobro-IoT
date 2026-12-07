"""Modulo de inferencia en vivo del clasificador de interaccion RetailAction.

Usa exclusivamente 6 articulaciones del tren superior (hombros, codos y munecas)
mediante 16 invariantes geometricos/cinematicos independientes de piernas/pies y
de la orientacion de la camara.
"""

from __future__ import annotations

from collections import deque
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn


COCO_UPPER_6 = (5, 6, 7, 8, 9, 10)  # L_sh, R_sh, L_el, R_el, L_wr, R_wr


def _cos_angle(a: np.ndarray, b: np.ndarray, c: np.ndarray) -> float:
    v1 = a - b
    v2 = c - b
    n1 = float(np.linalg.norm(v1))
    n2 = float(np.linalg.norm(v2))
    if n1 < 1e-5 or n2 < 1e-5:
        return 0.0
    return float(np.clip(np.dot(v1, v2) / (n1 * n2), -1.0, 1.0))


class RetailInteractionNet(nn.Module):
    def __init__(self, in_dim: int = 16, hidden: int = 48):
        super().__init__()
        self.net = nn.Sequential(
            nn.Conv1d(in_dim, hidden, kernel_size=3, padding=1),
            nn.BatchNorm1d(hidden),
            nn.GELU(),
            nn.Dropout(0.20),
            nn.Conv1d(hidden, hidden, kernel_size=3, padding=1),
            nn.BatchNorm1d(hidden),
            nn.GELU(),
            nn.Dropout(0.20),
            nn.Conv1d(hidden, hidden, kernel_size=3, padding=1),
            nn.BatchNorm1d(hidden),
            nn.GELU(),
        )
        self.head = nn.Sequential(
            nn.Linear(hidden * 2, 32),
            nn.GELU(),
            nn.Dropout(0.20),
            nn.Linear(32, 1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = self.net(x.transpose(1, 2))
        pooled = torch.cat([h.mean(dim=2), h.max(dim=2).values], dim=1)
        return self.head(pooled).squeeze(-1)


class LiveRetailInteractionScorer:
    """Evalua si los brazos de una persona realizan una interaccion activa (take/put/touch)."""

    def __init__(
        self,
        model_path: Path | str,
        device: str = "cuda:0",
        ema_alpha: float = 0.30,
    ) -> None:
        self.device = torch.device(device if torch.cuda.is_available() or device == "cpu" else "cpu")
        self.ema_alpha = ema_alpha

        ckpt = torch.load(model_path, map_location=self.device, weights_only=False)
        self.window_len = int(ckpt.get("window_len", 12))
        self.feat_mean = np.asarray(ckpt["feat_mean"], dtype=np.float32).reshape(1, -1)
        self.feat_std = np.asarray(ckpt["feat_std"], dtype=np.float32).reshape(1, -1)
        self.threshold = float(ckpt.get("threshold", 0.55))

        self.model = RetailInteractionNet(
            in_dim=int(ckpt.get("in_dim", 16)),
            hidden=int(ckpt.get("hidden", 48)),
        ).to(self.device)
        self.model.load_state_dict(ckpt["model_state_dict"])
        self.model.eval()

        self.histories: dict[int, deque[np.ndarray]] = {}
        self.prev_state: dict[int, tuple[np.ndarray | None, np.ndarray | None, float | None, float | None]] = {}
        self.ema_probs: dict[int, float] = {}

    def _frame_invariants(self, person_id: int, kps: np.ndarray) -> np.ndarray | None:
        kps = np.asarray(kps, dtype=np.float32)
        pts = np.stack([kps[i, :2] for i in COCO_UPPER_6], axis=0)
        cfs = np.array([kps[i, 2] for i in COCO_UPPER_6], dtype=np.float32)

        ls, rs, le, re, lw, rw = pts[0], pts[1], pts[2], pts[3], pts[4], pts[5]
        c_ls, c_rs, c_le, c_re, c_lw, c_rw = cfs[0], cfs[1], cfs[2], cfs[3], cfs[4], cfs[5]

        if (c_ls < 0.2 and c_rs < 0.2) or (c_lw < 0.18 and c_rw < 0.18):
            return None

        if c_ls >= 0.2 and c_rs >= 0.2:
            sh_center = 0.5 * (ls + rs)
            sh_w = float(np.linalg.norm(ls - rs))
        else:
            valid = pts[cfs >= 0.2]
            sh_center = valid.mean(axis=0) if len(valid) else np.zeros(2, dtype=np.float32)
            sh_w = 60.0
        scale = max(sh_w, 15.0)

        l_reach = float(np.linalg.norm(lw - ls)) / scale if (c_lw >= 0.18 and c_ls >= 0.2) else 0.0
        r_reach = float(np.linalg.norm(rw - rs)) / scale if (c_rw >= 0.18 and c_rs >= 0.2) else 0.0
        l_ang = _cos_angle(ls, le, lw) if (c_ls >= 0.2 and c_le >= 0.2 and c_lw >= 0.18) else 0.0
        r_ang = _cos_angle(rs, re, rw) if (c_rs >= 0.2 and c_re >= 0.2 and c_rw >= 0.18) else 0.0

        lw_c = float(np.linalg.norm(lw - sh_center)) / scale if c_lw >= 0.18 else 0.0
        rw_c = float(np.linalg.norm(rw - sh_center)) / scale if c_rw >= 0.18 else 0.0
        w_sep = float(np.linalg.norm(lw - rw)) / scale if (c_lw >= 0.18 and c_rw >= 0.18) else 0.0

        asym = abs(l_reach - r_reach)
        max_reach = max(l_reach, r_reach)
        min_wc = min(lw_c, rw_c) if (c_lw >= 0.18 and c_rw >= 0.18) else max(lw_c, rw_c)

        lw_norm = (lw - sh_center) / scale if c_lw >= 0.18 else None
        rw_norm = (rw - sh_center) / scale if c_rw >= 0.18 else None

        prev_lw, prev_rw, prev_lr, prev_rr = self.prev_state.get(person_id, (None, None, None, None))
        lw_spd = float(np.linalg.norm(lw_norm - prev_lw)) if (lw_norm is not None and prev_lw is not None) else 0.0
        rw_spd = float(np.linalg.norm(rw_norm - prev_rw)) if (rw_norm is not None and prev_rw is not None) else 0.0
        max_spd = max(lw_spd, rw_spd)
        l_rvel = (l_reach - prev_lr) if prev_lr is not None else 0.0
        r_rvel = (r_reach - prev_rr) if prev_rr is not None else 0.0
        arm_conf = float(np.mean([c_le, c_re, c_lw, c_rw]))

        self.prev_state[person_id] = (lw_norm, rw_norm, l_reach, r_reach)
        return np.clip(
            np.array(
                [
                    l_reach, r_reach, l_ang, r_ang,
                    lw_c, rw_c, w_sep, asym,
                    max_reach, min_wc, lw_spd, rw_spd,
                    max_spd, l_rvel, r_rvel, arm_conf,
                ],
                dtype=np.float32,
            ),
            -6.0,
            6.0,
        )

    @torch.no_grad()
    def update(self, person_id: int, kps: np.ndarray) -> float:
        inv = self._frame_invariants(person_id, kps)
        if inv is None:
            prev = self.ema_probs.get(person_id, 0.0) * 0.88
            self.ema_probs[person_id] = prev
            return prev

        hist = self.histories.setdefault(person_id, deque(maxlen=self.window_len))
        hist.append(inv)
        if len(hist) < max(6, self.window_len // 2):
            return self.ema_probs.get(person_id, 0.0)

        seq = np.stack(list(hist), axis=0)
        if len(seq) < self.window_len:
            seq = np.vstack([np.repeat(seq[:1], self.window_len - len(seq), axis=0), seq])

        seq_norm = np.clip((seq - self.feat_mean) / self.feat_std, -6.0, 6.0)[None, ...].astype(np.float32)
        prob = float(torch.sigmoid(self.model(torch.from_numpy(seq_norm).to(self.device))).item())

        prev = self.ema_probs.get(person_id, prob)
        smoothed = self.ema_alpha * prob + (1.0 - self.ema_alpha) * prev
        self.ema_probs[person_id] = smoothed
        return smoothed
