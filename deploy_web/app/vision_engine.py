"""Motor de vision autocontenido para produccion web (solo inferencia).

Integra:
  - YOLO11n + ByteTrack (personas, bolsos/mochilas y objetos)
  - YOLO11n-pose (esqueleto y manos)
  - Autoencoder PoseLift solo tren superior (no requiere pies ni piernas)
  - Clasificador visual temporal Zenodo (MobileNetV3-Small + 1D-CNN)
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import os
from pathlib import Path
import threading
import time

import cv2
import numpy as np
import torch
import torch.nn as nn
from torchvision import models
from ultralytics import YOLO

from app.concealment_rules import ConcealmentVerifier, build_clothing_pocket_box, build_strict_pocket_zone
from app.pose_anomaly import LivePoseAnomalyScorer
from app.retail_interaction import LiveRetailInteractionScorer


PERSON_CLASS = 0
BAG_CLASSES = {24: "mochila", 26: "bolso", 28: "maleta"}
PRODUCT_CLASSES = {
    39: "botella", 40: "copa", 41: "vaso/taza", 42: "cubierto", 43: "cubierto",
    44: "cubierto", 45: "recipiente", 46: "fruta", 47: "fruta", 48: "alimento",
    49: "fruta", 63: "laptop", 64: "mouse", 65: "control", 66: "teclado",
    67: "celular", 73: "libro/caja", 74: "reloj", 76: "tijeras", 77: "objeto", 79: "articulo",
}
TRACKED_CLASSES = sorted([PERSON_CLASS, *BAG_CLASSES.keys(), *PRODUCT_CLASSES.keys()])

KP_NOSE = 0
KP_L_SHOULDER, KP_R_SHOULDER = 5, 6
KP_L_ELBOW, KP_R_ELBOW = 7, 8
KP_L_WRIST, KP_R_WRIST = 9, 10
KP_L_HIP, KP_R_HIP = 11, 12
KP_L_KNEE, KP_R_KNEE = 13, 14
KP_L_ANKLE, KP_R_ANKLE = 15, 16

SKELETON_EDGES = [
    (KP_L_SHOULDER, KP_R_SHOULDER), (KP_L_SHOULDER, KP_L_ELBOW), (KP_L_ELBOW, KP_L_WRIST),
    (KP_R_SHOULDER, KP_R_ELBOW), (KP_R_ELBOW, KP_R_WRIST), (KP_L_SHOULDER, KP_L_HIP),
    (KP_R_SHOULDER, KP_R_HIP), (KP_L_HIP, KP_R_HIP), (KP_L_HIP, KP_L_KNEE),
    (KP_L_KNEE, KP_L_ANKLE), (KP_R_HIP, KP_R_KNEE), (KP_R_KNEE, KP_R_ANKLE),
]

IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 3, 1, 1)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 3, 1, 1)


class TemporalConvNet(nn.Module):
    def __init__(self, in_dim: int = 576, hidden_dim: int = 128, dropout: float = 0.35):
        super().__init__()
        self.proj = nn.Sequential(
            nn.Linear(in_dim, hidden_dim), nn.LayerNorm(hidden_dim), nn.GELU(), nn.Dropout(dropout)
        )
        self.conv = nn.Sequential(
            nn.Conv1d(hidden_dim, hidden_dim, kernel_size=3, padding=1),
            nn.BatchNorm1d(hidden_dim), nn.GELU(), nn.Dropout(dropout),
            nn.Conv1d(hidden_dim, hidden_dim, kernel_size=3, padding=1),
            nn.BatchNorm1d(hidden_dim), nn.GELU(),
        )
        self.attn = nn.Linear(hidden_dim, 1)
        self.head = nn.Sequential(nn.Dropout(dropout), nn.Linear(hidden_dim * 2, 1))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = self.proj(x)
        c = self.conv(h.transpose(1, 2)).transpose(1, 2) + h
        w = torch.softmax(self.attn(c), dim=1)
        return self.head(torch.cat([(c * w).sum(dim=1), c.max(dim=1).values], dim=1)).squeeze(-1)


class TemporalBiGRU(nn.Module):
    def __init__(self, in_dim: int = 576, hidden_dim: int = 96, dropout: float = 0.35):
        super().__init__()
        self.proj = nn.Sequential(nn.Linear(in_dim, 128), nn.LayerNorm(128), nn.GELU(), nn.Dropout(dropout))
        self.gru = nn.GRU(128, hidden_dim, num_layers=2, batch_first=True, bidirectional=True, dropout=dropout)
        self.attn = nn.Linear(hidden_dim * 2, 1)
        self.head = nn.Sequential(nn.Dropout(dropout), nn.Linear(hidden_dim * 2, 1))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out, _ = self.gru(self.proj(x))
        w = torch.softmax(self.attn(out), dim=1)
        return self.head((out * w).sum(dim=1)).squeeze(-1)


class LiveVisualConcealmentScorer:
    def __init__(
        self,
        model_path: Path,
        device: str = "cuda:0",
        sample_every_n_frames: int = 4,
        ema_alpha: float = 0.35,
    ) -> None:
        self.device = torch.device(device if torch.cuda.is_available() or device == "cpu" else "cpu")
        self.sample_every_n_frames = max(1, sample_every_n_frames)
        self.ema_alpha = ema_alpha

        ckpt = torch.load(model_path, map_location=self.device, weights_only=False)
        self.arch = str(ckpt.get("arch", "temporal_1d_cnn"))
        self.num_frames = int(ckpt.get("num_frames", 16))
        self.feat_mean = np.asarray(ckpt["feat_mean"], dtype=np.float32).reshape(1, -1)
        self.feat_std = np.asarray(ckpt["feat_std"], dtype=np.float32).reshape(1, -1)

        weights = models.MobileNet_V3_Small_Weights.DEFAULT
        self.backbone = models.mobilenet_v3_small(weights=weights)
        self.backbone.classifier = nn.Identity()
        self.backbone.eval().to(self.device)

        self.temporal_model: nn.Module = (
            TemporalBiGRU(in_dim=576) if self.arch == "temporal_bigru_attn" else TemporalConvNet(in_dim=576)
        )
        self.temporal_model.load_state_dict(ckpt["model_state_dict"])
        self.temporal_model.eval().to(self.device)

        self.emb_buffer: deque[np.ndarray] = deque(maxlen=self.num_frames)
        self.last_prob = 0.0
        self.baseline_prob = 0.45
        self.baseline_updates = 0
        self.last_spike = 0.0
        self.last_calibrated = 0.0

    @torch.no_grad()
    def update(self, frame_bgr: np.ndarray, frame_idx: int) -> tuple[float, float, float]:
        """Devuelve (raw_prob, visual_spike_sobre_fondo, calibrated_prob)."""
        if frame_idx % self.sample_every_n_frames != 0 and len(self.emb_buffer) > 0:
            return self.last_prob, self.last_spike, self.last_calibrated

        rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
        resized = cv2.resize(rgb, (224, 224), interpolation=cv2.INTER_AREA)
        x = resized.transpose(2, 0, 1)[None, ...].astype(np.float32) / 255.0
        x = (x - IMAGENET_MEAN) / IMAGENET_STD

        emb = self.backbone(torch.from_numpy(x).to(self.device)).cpu().numpy()[0]
        self.emb_buffer.append(emb)
        if len(self.emb_buffer) < max(6, self.num_frames // 2):
            return self.last_prob, self.last_spike, self.last_calibrated

        seq = np.stack(list(self.emb_buffer), axis=0)
        if len(seq) < self.num_frames:
            seq = np.vstack([np.repeat(seq[:1], self.num_frames - len(seq), axis=0), seq])

        seq_norm = ((seq - self.feat_mean) / self.feat_std)[None, ...].astype(np.float32)
        prob = float(torch.sigmoid(self.temporal_model(torch.from_numpy(seq_norm).to(self.device))).item())
        self.last_prob = prob if self.last_prob == 0.0 else (self.ema_alpha * prob + (1.0 - self.ema_alpha) * self.last_prob)

        # Calibracion adaptativa de fondo: absorbe el sesgo estatico de la camara local
        if self.baseline_updates < 12:
            alpha_b = 0.25
        else:
            alpha_b = 0.03
        self.baseline_prob = (1.0 - alpha_b) * self.baseline_prob + alpha_b * self.last_prob
        self.baseline_updates += 1

        self.last_spike = max(0.0, self.last_prob - self.baseline_prob)
        self.last_calibrated = float(np.clip(0.32 * self.last_prob + 1.85 * self.last_spike, 0.0, 1.0))
        return self.last_prob, self.last_spike, self.last_calibrated


@dataclass
class TrackedProduct:
    track_id: int
    class_name: str
    first_seen_frame: int
    last_seen_frame: int
    visible_frames: int = 1
    manipulated_frames: int = 0
    near_zone_frames: int = 0
    last_box: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    last_zone_type: str = ""
    last_person_id: int | None = None
    alerted: bool = False


@dataclass
class PersonPoseInfo:
    person_id: int
    box: tuple[float, float, float, float]
    wrists: list[tuple[float, float]] = field(default_factory=list)
    torso_box: tuple[float, float, float, float] | None = None
    keypoints: np.ndarray | None = None
    pose_prob: float = 0.0
    retail_prob: float = 0.0
    action_text: str = "Quieto / observando"
    action_level: str = "normal"


def _center(b: tuple[float, float, float, float]) -> tuple[float, float]:
    return ((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5)


def _diag(b: tuple[float, float, float, float]) -> float:
    return float(np.hypot(max(1.0, b[2] - b[0]), max(1.0, b[3] - b[1])))


def _expand(b: tuple[float, float, float, float], m: float) -> tuple[float, float, float, float]:
    w, h = b[2] - b[0], b[3] - b[1]
    return (b[0] - w * m, b[1] - h * m, b[2] + w * m, b[3] + h * m)


def _in_box(pt: tuple[float, float], b: tuple[float, float, float, float]) -> bool:
    return b[0] <= pt[0] <= b[2] and b[1] <= pt[1] <= b[3]


def _iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    inter = max(0.0, min(a[2], b[2]) - max(a[0], b[0])) * max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    if inter <= 0.0:
        return 0.0
    return inter / (max(1.0, (a[2] - a[0]) * (a[3] - a[1])) + max(1.0, (b[2] - b[0]) * (b[3] - b[1])) - inter)


def _torso_box(kps: np.ndarray, pbox: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    return build_clothing_pocket_box(kps, pbox)


def _draw_skeleton(vis: np.ndarray, kps: np.ndarray) -> None:
    for a, b in SKELETON_EDGES:
        if kps[a, 2] >= 0.25 and kps[b, 2] >= 0.25:
            pa, pb = (int(kps[a, 0]), int(kps[a, 1])), (int(kps[b, 0]), int(kps[b, 1]))
            if (pa[0] > 0 or pa[1] > 0) and (pb[0] > 0 or pb[1] > 0):
                cv2.line(vis, pa, pb, (255, 220, 80), 2, cv2.LINE_AA)
    for idx in range(len(kps)):
        if kps[idx, 2] >= 0.25 and (kps[idx, 0] > 0 or kps[idx, 1] > 0):
            pt = (int(kps[idx, 0]), int(kps[idx, 1]))
            if idx in (KP_L_WRIST, KP_R_WRIST):
                cv2.circle(vis, pt, 7, (0, 255, 255), -1)
                cv2.circle(vis, pt, 7, (0, 0, 0), 1)
            else:
                cv2.circle(vis, pt, 3, (120, 255, 180), -1)


class VisionEngine:
    """Servicio de inferencia continuo para integracion con aplicaciones web."""

    def __init__(
        self,
        base_dir: Path,
        source: str = "auto",
        device: str = "auto",
        conf: float = 0.25,
        alert_thresh: float = 0.72,
        pose_weight: float = 0.20,
        pose_sensitivity: float = 0.55,
        mirror: bool = True,
    ) -> None:
        self.base_dir = Path(base_dir)
        self.models_dir = self.base_dir / "models"
        self.evidence_dir = self.base_dir / "runtime_data" / "evidence"
        self.evidence_dir.mkdir(parents=True, exist_ok=True)

        self.requested_source = str(source).strip() if source is not None else "auto"
        self.source = self.requested_source or "auto"
        self.device = ("cuda:0" if torch.cuda.is_available() else "cpu") if device == "auto" else device
        self.is_cuda = self.device.startswith("cuda")
        self.conf = conf
        self.alert_thresh = alert_thresh
        self.pose_weight = float(np.clip(pose_weight, 0.0, 0.5))
        self.pose_sensitivity = pose_sensitivity
        self.mirror_requested = mirror

        self.det_model = None
        self.pose_model = None
        self.pose_scorer = None
        self.visual_scorer = None
        self.retail_scorer = None
        self.cap: cv2.VideoCapture | None = None
        self.is_camera = self.source.lower() == "auto" or self.source.isdigit()
        self.fps_src = 25.0
        self.mirror = self.is_camera and mirror
        self.paused = False
        self.running = True

        self.lock = threading.Lock()
        self.latest_jpeg: bytes | None = None
        self.latest_raw: np.ndarray | None = None
        self.verifier = ConcealmentVerifier(fps=self.fps_src)
        self.centers_hist: dict[int, deque[tuple[float, float]]] = {}
        self.wrists_hist: dict[int, deque[tuple[float, float]]] = {}
        self.alerts: list[dict] = []
        self.action_log: list[str] = []
        self.last_logged_action = ""

        self.status: dict = {
            "ok": True,
            "ready": False,
            "camera_connected": False,
            "source": self.source,
            "device": self.device,
            "pose_mode": "upper_body_only",
            "models": {
                "yolo_det": False,
                "yolo_pose": False,
                "poselift_upper_body": False,
                "zenodo_temporal": False,
                "retailaction_interaction": False,
            },
            "fps": 0.0,
            "vram_mb": 0.0,
            "main_action": "Iniciando modelos IA...",
            "action_level": "normal",
            "visual_prob": 0.0,
            "pose_prob": 0.0,
            "retail_prob": 0.0,
            "fused_risk": 0.0,
            "alert_thresh": self.alert_thresh,
            "persons": 0,
            "bags": 0,
            "objects": 0,
            "alerts_count": 0,
            "action_log": [],
            "paused": False,
            "mirror": self.mirror,
            "status_message": "Cargando modelos y buscando camara conectada...",
        }

    def _try_open_camera_index(self, idx: int) -> cv2.VideoCapture | None:
        backends = [cv2.CAP_DSHOW, cv2.CAP_ANY] if os.name == "nt" else [cv2.CAP_ANY]
        for backend in backends:
            cap = cv2.VideoCapture(idx, backend) if backend != cv2.CAP_ANY else cv2.VideoCapture(idx)
            if not cap.isOpened():
                cap.release()
                continue
            ok, frame = cap.read()
            if ok and frame is not None and frame.size > 0:
                return cap
            cap.release()
        return None

    def _open_video_source(self) -> bool:
        if self.cap is not None:
            try:
                self.cap.release()
            except Exception:
                pass
            self.cap = None

        req = self.requested_source.strip()
        if not req or req.lower() == "auto" or req.isdigit():
            self.is_camera = True
            candidates = list(range(6))
            if req.isdigit():
                preferred = int(req)
                candidates = [preferred] + [i for i in range(6) if i != preferred]

            for idx in candidates:
                cap = self._try_open_camera_index(idx)
                if cap is not None:
                    self.cap = cap
                    self.source = str(idx)
                    self.mirror = self.mirror_requested
                    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
                    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
                    print(f"[VisionEngine] Camara conectada automaticamente en indice {idx} ({w}x{h})", flush=True)
                    break
        else:
            self.is_camera = False
            cap = cv2.VideoCapture(req)
            if cap.isOpened():
                self.cap = cap
                self.source = req
                self.mirror = False
            else:
                cap.release()

        if self.cap is None or not self.cap.isOpened():
            with self.lock:
                self.status["camera_connected"] = False
                self.status["main_action"] = "Buscando camara conectada..."
                self.status["status_message"] = f"Sin camara detectada (fuente: {self.requested_source})"
            return False

        self.fps_src = float(self.cap.get(cv2.CAP_PROP_FPS) or 25.0)
        if self.fps_src <= 1.0:
            self.fps_src = 25.0
        self.verifier = ConcealmentVerifier(fps=self.fps_src)

        with self.lock:
            self.status["camera_connected"] = True
            self.status["source"] = self.source
            self.status["mirror"] = self.mirror
            self.status["status_message"] = f"Camara conectada (indice {self.source})" if self.is_camera else f"Fuente conectada ({self.source})"
        return True

    def _load_models(self) -> None:
        print(f"[VisionEngine] Cargando modelos desde {self.models_dir} en {self.device}...", flush=True)
        self.det_model = YOLO(str(self.models_dir / "yolo11n.pt"))
        self.pose_model = YOLO(str(self.models_dir / "yolo11n-pose.pt"))

        pose_dir = self.models_dir / "poselift_upper_body"
        self.pose_scorer = (
            LivePoseAnomalyScorer(pose_dir, device=self.device, sensitivity=self.pose_sensitivity)
            if (pose_dir / "autoencoder.pt").exists()
            else None
        )
        zenodo_ckpt = self.models_dir / "zenodo_baseline" / "best_temporal_model.pt"
        self.visual_scorer = (
            LiveVisualConcealmentScorer(zenodo_ckpt, device=self.device, sample_every_n_frames=4)
            if zenodo_ckpt.exists()
            else None
        )
        retail_ckpt = self.models_dir / "retailaction_interaction" / "model.pt"
        self.retail_scorer = (
            LiveRetailInteractionScorer(retail_ckpt, device=self.device)
            if retail_ckpt.exists()
            else None
        )

        with self.lock:
            self.status["models"] = {
                "yolo_det": True,
                "yolo_pose": True,
                "poselift_upper_body": self.pose_scorer is not None,
                "zenodo_temporal": self.visual_scorer is not None,
                "retailaction_interaction": self.retail_scorer is not None,
            }
            self.status["ready"] = True
            self.status["main_action"] = "Conectando camara..."

    def _classify_action(
        self,
        pinfo: PersonPoseInfo,
        products_now: dict[int, tuple[str, tuple[float, float, float, float]]],
        bags: dict[int, tuple[str, tuple[float, float, float, float]]],
        body_speed: float,
        wrist_speed: float,
        recent_obj_msg: str,
        fused_risk: float,
    ) -> tuple[str, str]:
        if recent_obj_msg:
            return recent_obj_msg, "alert"

        pdiag = max(1.0, _diag(pinfo.box))
        kps = pinfo.keypoints

        held_name, held_box, best_d = "", None, 999.0
        for _, (oname, obox) in products_now.items():
            oc = _center(obox)
            near = False
            for wx, wy in pinfo.wrists:
                d = float(np.hypot(oc[0] - wx, oc[1] - wy)) / pdiag
                if d <= 0.28 and d < best_d:
                    best_d, near, held_name, held_box = d, True, oname, obox
            if not near and _in_box(oc, pinfo.box) and best_d > 0.30:
                best_d, held_name, held_box = 0.30, oname, obox

        near_bag = ""
        for _, (bname, bbox) in bags.items():
            eb = _expand(bbox, 0.25)
            if held_box is not None and _in_box(_center(held_box), eb):
                return f"Llevando {held_name} hacia {bname}", "warn"
            if any(_in_box(w, eb) for w in pinfo.wrists):
                near_bag = bname

        if held_box is not None and pinfo.torso_box is not None and _in_box(_center(held_box), pinfo.torso_box):
            return f"Llevando {held_name} hacia ropa/bolsillo", "warn"
        if held_name:
            return f"Sosteniendo / manipulando {held_name}", "info"
        if near_bag and pinfo.retail_prob >= 0.55:
            return f"Interactuando cerca de {near_bag}", "warn"
        if near_bag:
            return f"Mano cerca de {near_bag}", "info"

        if kps is not None:
            sh_pts = [kps[i] for i in (KP_L_SHOULDER, KP_R_SHOULDER) if kps[i, 2] >= 0.25]
            w_pts = [kps[i] for i in (KP_L_WRIST, KP_R_WRIST) if kps[i, 2] >= 0.25]
            if sh_pts:
                sh_y = float(np.mean([p[1] for p in sh_pts]))
                sh_w = (
                    float(np.hypot(sh_pts[0][0] - sh_pts[1][0], sh_pts[0][1] - sh_pts[1][1]))
                    if len(sh_pts) == 2
                    else max(20.0, (pinfo.box[2] - pinfo.box[0]) * 0.45)
                )
                if w_pts and any(wp[1] < sh_y - 0.14 * pdiag for wp in w_pts):
                    return "Levantando mano", "normal"
                if kps[KP_NOSE, 2] >= 0.25 and (kps[KP_NOSE, 1] - sh_y) / max(15.0, sh_w) > -0.10:
                    return "Agachandose / inclinandose", "info"

        # Solo reporta interaccion activa si el modelo de RetailAction lo confirma
        if pinfo.retail_prob >= 0.65:
            return "Interactuando / tomando algo", "info"
        if fused_risk >= self.alert_thresh:
            return "POSIBLE OCULTAMIENTO (consenso multi-modelo)", "alert"
        if wrist_speed > 0.14:
            return "Moviendo manos (normal)", "normal"
        if body_speed > 0.09:
            return "Caminando / desplazandose", "normal"
        return "Quieto / observando", "normal"

    def handle_command(self, cmd: str, value: str = "") -> str:
        with self.lock:
            if cmd == "toggle_mirror":
                self.mirror = not self.mirror
                self.status["mirror"] = self.mirror
                msg = f"Espejo: {'ACTIVADO' if self.mirror else 'DESACTIVADO'}"
            elif cmd == "toggle_pause":
                self.paused = not self.paused
                self.status["paused"] = self.paused
                msg = "Video pausado" if self.paused else "Video reanudado"
            elif cmd == "clear_log":
                self.alerts.clear()
                self.action_log.clear()
                self.last_logged_action = ""
                self.verifier.reset()
                msg = "Historial limpiado"
            elif cmd == "set_threshold" and value:
                self.alert_thresh = float(np.clip(float(value), 0.30, 0.95))
                self.status["alert_thresh"] = self.alert_thresh
                msg = f"Umbral actualizado a {self.alert_thresh:.2f}"
            elif cmd == "snapshot":
                if self.latest_raw is not None:
                    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
                    fname = f"manual_{ts}.jpg"
                    cv2.imwrite(str(self.evidence_dir / fname), self.latest_raw)
                    msg = f"Evidencia guardada: /evidence/{fname}"
                else:
                    msg = "Sin fotograma disponible"
            else:
                msg = f"Comando no reconocido: {cmd}"
            self.status["status_message"] = msg
            return msg

    def run_loop(self) -> None:
        self._load_models()
        if self.is_cuda:
            torch.cuda.reset_peak_memory_stats()

        frame_idx = 0
        t_prev = time.perf_counter()
        fps_ema = 0.0
        high_streak = 0
        last_alert_frame = -999999
        recent_obj_msg = ""
        recent_obj_until = -1
        read_failures = 0

        print(f"[VisionEngine] Activo en {self.device} (solo tren superior, peso pose={self.pose_weight})", flush=True)
        try:
            while self.running:
                if self.cap is None or not self.cap.isOpened():
                    if not self._open_video_source():
                        time.sleep(2.0)
                        continue
                    read_failures = 0

                if self.paused:
                    time.sleep(0.05)
                    continue

                ret, frame = self.cap.read()
                if not ret or frame is None:
                    if not self.is_camera:
                        self.cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                        continue
                    read_failures += 1
                    if read_failures >= 30:
                        print("[VisionEngine] Camara desconectada, buscando camara nuevamente...", flush=True)
                        self._open_video_source()
                        read_failures = 0
                        time.sleep(1.0)
                    else:
                        time.sleep(0.05)
                    continue
                read_failures = 0

                if self.mirror:
                    frame = cv2.flip(frame, 1)

                with self.lock:
                    self.latest_raw = frame.copy()

                det_res = self.det_model.track(
                    frame, persist=True, tracker="bytetrack.yaml",
                    classes=TRACKED_CLASSES, conf=self.conf, imgsz=640,
                    device=self.device, verbose=False,
                )[0]
                pose_res = self.pose_model.predict(
                    frame, conf=max(0.25, self.conf), imgsz=640,
                    device=self.device, verbose=False,
                )[0]

                persons: dict[int, tuple[float, float, float, float]] = {}
                bags: dict[int, tuple[str, tuple[float, float, float, float]]] = {}
                products_now: dict[int, tuple[str, tuple[float, float, float, float]]] = {}

                if det_res.boxes is not None and len(det_res.boxes) > 0:
                    xyxy = det_res.boxes.xyxy.cpu().numpy()
                    clss = det_res.boxes.cls.cpu().numpy().astype(int)
                    ids = det_res.boxes.id.cpu().numpy().astype(int) if det_res.boxes.id is not None else np.arange(len(xyxy))
                    for box, cid, tid in zip(xyxy, clss, ids):
                        b = tuple(map(float, box))
                        if cid == PERSON_CLASS:
                            persons[int(tid)] = b
                        elif cid in BAG_CLASSES:
                            bags[int(tid)] = (BAG_CLASSES[cid], b)
                        elif cid in PRODUCT_CLASSES:
                            products_now[int(tid)] = (PRODUCT_CLASSES[cid], b)

                pose_boxes = pose_res.boxes.xyxy.cpu().numpy() if (pose_res.boxes is not None and len(pose_res.boxes) > 0) else np.empty((0, 4))
                pose_kps = pose_res.keypoints.data.cpu().numpy() if (pose_res.keypoints is not None and len(pose_res.keypoints.data) > 0) else np.empty((0, 17, 3))

                person_poses: dict[int, PersonPoseInfo] = {}
                used_p = set()
                for pid, pbox in persons.items():
                    best_i, best_iou = -1, 0.2
                    for i in range(len(pose_boxes)):
                        if i in used_p:
                            continue
                        val = _iou(pbox, tuple(map(float, pose_boxes[i])))
                        if val > best_iou:
                            best_iou, best_i = val, i
                    info = PersonPoseInfo(person_id=pid, box=pbox)
                    if best_i >= 0:
                        used_p.add(best_i)
                        kps = pose_kps[best_i]
                        info.keypoints = kps
                        for w_i in (KP_L_WRIST, KP_R_WRIST):
                            if kps[w_i, 2] >= 0.25 and (kps[w_i, 0] > 0 or kps[w_i, 1] > 0):
                                info.wrists.append((float(kps[w_i, 0]), float(kps[w_i, 1])))
                        info.torso_box = _torso_box(kps, pbox)
                    else:
                        info.torso_box = _torso_box(np.zeros((17, 3)), pbox)
                    person_poses[pid] = info

                pose_prob_now = 0.0
                retail_prob_now = 0.0
                retail_probs_map: dict[int, float] = {}
                for pid, pinfo in person_poses.items():
                    if pinfo.keypoints is not None:
                        if self.pose_scorer is not None:
                            _, pp = self.pose_scorer.update(pid, frame_idx, pinfo.box, pinfo.keypoints)
                            pinfo.pose_prob = pp
                            pose_prob_now = max(pose_prob_now, pp)
                        if self.retail_scorer is not None:
                            rp = self.retail_scorer.update(pid, pinfo.keypoints)
                            pinfo.retail_prob = rp
                            retail_probs_map[pid] = rp
                            retail_prob_now = max(retail_prob_now, rp)

                if self.visual_scorer is not None:
                    visual_raw_now, visual_spike_now, visual_cal_now = self.visual_scorer.update(frame, frame_idx)
                else:
                    visual_raw_now, visual_spike_now, visual_cal_now = 0.0, 0.0, 0.0

                # Verificacion multi-modelo (YOLO + RetailAction + Zenodo + PoseLift)
                obj_boost = 0.0
                conc_events = self.verifier.evaluate_frame(
                    frame_idx=frame_idx,
                    person_poses=person_poses,
                    products_now=products_now,
                    bags=bags,
                    visual_prob=visual_raw_now,
                    visual_spike=visual_spike_now,
                    pose_prob=pose_prob_now,
                    retail_probs=retail_probs_map,
                )
                for ev in conc_events:
                    obj_boost = max(obj_boost, 0.45)
                    fname = f"pocket_alert_{datetime.now().strftime('%Y%m%d_%H%M%S')}_f{frame_idx}.jpg"
                    cv2.imwrite(str(self.evidence_dir / fname), frame)
                    self.alerts.append({
                        "id": len(self.alerts) + 1,
                        "rule": ev.rule,
                        "alert_type": ev.alert_type,
                        "zone": ev.zone,
                        "product": ev.product,
                        "person_id": ev.person_id,
                        "models_agreed": ev.models_agreed,
                        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
                        "confidence": ev.confidence,
                        "evidence_url": f"/evidence/{fname}",
                    })
                    recent_obj_msg = ev.banner_text
                    recent_obj_until = frame_idx + int(self.fps_src * 3.5)

                if frame_idx > recent_obj_until:
                    recent_obj_msg = ""

                # Fusion real de los 4 modelos (calibrada para evitar falsos en reposo)
                if len(persons) > 0:
                    w_pose = self.pose_weight
                    w_retail = 0.25 if self.retail_scorer is not None else 0.0
                    w_vis = max(0.35, 1.0 - w_pose - w_retail)
                    base_fused = w_vis * visual_cal_now + w_retail * retail_prob_now + w_pose * pose_prob_now
                else:
                    base_fused = 0.0

                if recent_obj_msg:
                    fused_risk = float(np.clip(max(base_fused + obj_boost, 0.85), 0.0, 1.0))
                else:
                    fused_risk = float(np.clip(base_fused, 0.0, 1.0))

                high_streak = (high_streak + 1) if fused_risk >= self.alert_thresh else 0
                if high_streak >= 8 and (frame_idx - last_alert_frame) >= 50:
                    last_alert_frame = frame_idx
                    fname = f"fused_alert_{datetime.now().strftime('%Y%m%d_%H%M%S')}_f{frame_idx}.jpg"
                    cv2.imwrite(str(self.evidence_dir / fname), frame)
                    self.alerts.append({
                        "id": len(self.alerts) + 1,
                        "alert_type": "secuencia_ocultamiento",
                        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
                        "confidence": round(fused_risk, 3),
                        "evidence_url": f"/evidence/{fname}",
                    })

                main_action, main_level = "Sin persona en escena", "normal"
                prio = {"normal": 0, "info": 1, "warn": 2, "alert": 3}

                for pid, pinfo in person_poses.items():
                    diag = max(1.0, _diag(pinfo.box))
                    ch = self.centers_hist.setdefault(pid, deque(maxlen=8))
                    ch.append(_center(pinfo.box))
                    bspeed = float(np.hypot(ch[-1][0] - ch[0][0], ch[-1][1] - ch[0][1])) / diag if len(ch) >= 4 else 0.0
                    wspeed = 0.0
                    if pinfo.wrists:
                        wp = pinfo.wrists[0] if len(pinfo.wrists) == 1 else (
                            (pinfo.wrists[0][0] + pinfo.wrists[1][0]) * 0.5,
                            (pinfo.wrists[0][1] + pinfo.wrists[1][1]) * 0.5,
                        )
                        wh = self.wrists_hist.setdefault(pid, deque(maxlen=6))
                        wh.append(wp)
                        if len(wh) >= 3:
                            wspeed = float(np.hypot(wh[-1][0] - wh[-3][0], wh[-1][1] - wh[-3][1])) / diag

                    act_txt, act_lvl = self._classify_action(
                        pinfo, products_now, bags, bspeed, wspeed, recent_obj_msg, fused_risk
                    )
                    pinfo.action_text, pinfo.action_level = act_txt, act_lvl
                    if prio[act_lvl] >= prio[main_level] or main_action == "Sin persona en escena":
                        main_action, main_level = act_txt, act_lvl

                if main_action != self.last_logged_action:
                    self.action_log.append(f"{datetime.now().strftime('%H:%M:%S')} - {main_action}")
                    self.action_log = self.action_log[-30:]
                    self.last_logged_action = main_action

                vis = frame.copy()
                cmap = {"alert": (40, 50, 255), "warn": (20, 165, 255), "info": (255, 200, 60), "normal": (90, 220, 120)}
                for pid, pinfo in person_poses.items():
                    x1, y1, x2, y2 = map(int, pinfo.box)
                    col = cmap.get(pinfo.action_level, (255, 180, 0))
                    cv2.rectangle(vis, (x1, y1), (x2, y2), col, 2)
                    if pinfo.torso_box is not None:
                        tx1, ty1, tx2, ty2 = map(int, pinfo.torso_box)
                        cv2.rectangle(vis, (tx1, ty1), (tx2, ty2), (200, 120, 255), 1)
                    if pinfo.keypoints is not None:
                        _draw_skeleton(vis, pinfo.keypoints)
                    tag = f"P#{pid}: {pinfo.action_text}"
                    cv2.rectangle(vis, (x1, max(0, y1 - 24)), (min(vis.shape[1], x1 + 8 * len(tag) + 12), max(24, y1)), col, -1)
                    cv2.putText(vis, tag, (x1 + 4, max(17, y1 - 7)), cv2.FONT_HERSHEY_SIMPLEX, 0.46, (15, 15, 15), 2, cv2.LINE_AA)

                for bid, (bname, bbox) in bags.items():
                    x1, y1, x2, y2 = map(int, bbox)
                    cv2.rectangle(vis, (x1, y1), (x2, y2), (0, 140, 255), 2)
                    cv2.putText(vis, f"{bname} #{bid}", (x1, max(16, y1 - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 140, 255), 2, cv2.LINE_AA)

                for oid, (oname, obox) in products_now.items():
                    x1, y1, x2, y2 = map(int, obox)
                    cv2.rectangle(vis, (x1, y1), (x2, y2), (60, 230, 80), 2)
                    cv2.putText(vis, f"{oname} #{oid}", (x1, max(16, y1 - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (60, 230, 80), 2, cv2.LINE_AA)

                ok, jpg = cv2.imencode(".jpg", vis, [cv2.IMWRITE_JPEG_QUALITY, 82])
                now = time.perf_counter()
                inst_fps = 1.0 / max(1e-4, now - t_prev)
                t_prev = now
                fps_ema = inst_fps if fps_ema == 0.0 else 0.15 * inst_fps + 0.85 * fps_ema
                vram_mb = round(torch.cuda.max_memory_allocated() / 1024**2, 1) if self.is_cuda else 0.0

                with self.lock:
                    if ok:
                        self.latest_jpeg = jpg.tobytes()
                    self.status.update({
                        "fps": round(fps_ema, 1),
                        "vram_mb": vram_mb,
                        "main_action": main_action,
                        "action_level": main_level,
                        "visual_prob": round(visual_cal_now, 4),
                        "visual_raw_prob": round(visual_raw_now, 4),
                        "pose_prob": round(pose_prob_now, 4),
                        "retail_prob": round(retail_prob_now, 4),
                        "fused_risk": round(fused_risk, 4),
                        "persons": len(persons),
                        "bags": len(bags),
                        "objects": len(products_now),
                        "alerts_count": len(self.alerts),
                        "action_log": list(self.action_log),
                        "paused": self.paused,
                    })

                frame_idx += 1
        finally:
            if self.cap is not None:
                self.cap.release()
