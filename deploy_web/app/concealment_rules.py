"""Verificador multi-modelo v2 de ocultamiento en bolsillos, ropa y bolsos.

Disenado para eliminar falsos positivos por simplemente ver o mover una mano:
  - Zona de bolsillo restringida al tercio inferior / laterales de cintura-bolsillo
    y a bolsos/mochilas (nunca el centro del pecho o gestos normales).
  - Ruta A (objeto confirmado -> bolsillo/bolso): requiere producto detectado
    por YOLO (>= 3 frames), sostenido cerca de mano (>= 2 frames), que entra a
    bolso/mochila o bolsillo/ropa y desaparece >= 5 frames.
  - Ruta B (objeto en mano -> mano entra/baja a bolsillo o bolso): requiere
    producto YOLO sostenido que desaparece y mano entrando a bolsillo/bolso o
    ocluyendose, corroborado por al menos 1 modelo (RetailAction / Zenodo / PoseLift)
    o por zona de bolso real.
  - Ruta C (articulos pequenos no-COCO — consenso estricto de los 4 modelos):
    NUNCA dispara solo por mover una mano. Exige simultaneamente:
      1) RetailAction confirmo interaccion real de toma (retail_prob >= 0.62)
         en los ultimos 3 segundos, Y
      2) Mano entra especificamente a bolso/mochila (>= 8 frames) o zona de
         bolsillo inferior (>= 10 frames) tras haber estado extendida, Y
      3) Corroboracion de Zenodo (pico visual sobre linea base adaptativa >= +0.12)
         O PoseLift tren superior (pose_prob >= 0.38).
"""

from __future__ import annotations

from dataclasses import dataclass
import numpy as np


KP_L_SHOULDER, KP_R_SHOULDER = 5, 6
KP_L_WRIST, KP_R_WRIST = 9, 10
KP_L_HIP, KP_R_HIP = 11, 12


@dataclass
class TrackedObjectState:
    track_id: int
    class_name: str
    first_seen_frame: int
    last_seen_frame: int
    visible_frames: int = 1
    manipulated_frames: int = 0
    near_bag_frames: int = 0
    near_pocket_frames: int = 0
    last_box: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    last_zone_type: str = ""
    last_person_id: int | None = None
    holding_wrist_idx: int | None = None
    alerted: bool = False


@dataclass
class PersonHandMemory:
    last_extended_frame: int = -999999
    extended_streak: int = 0
    last_retail_take_frame: int = -999999
    retail_take_streak: int = 0
    pocket_after_take_streak: int = 0
    bag_after_take_streak: int = 0
    last_hand_alert_frame: int = -999999
    had_wrists_recently_frame: int = -999999
    last_wrist_in_zone: str = ""


@dataclass
class ConcealmentEvent:
    rule: str
    alert_type: str
    banner_text: str
    zone: str
    product: str
    person_id: int | None
    confidence: float
    models_agreed: list[str]


def box_center(b: tuple[float, float, float, float]) -> tuple[float, float]:
    return ((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5)


def box_diag(b: tuple[float, float, float, float]) -> float:
    return float(np.hypot(max(1.0, b[2] - b[0]), max(1.0, b[3] - b[1])))


def expand_box(b: tuple[float, float, float, float], m: float) -> tuple[float, float, float, float]:
    w, h = b[2] - b[0], b[3] - b[1]
    return (b[0] - w * m, b[1] - h * m, b[2] + w * m, b[3] + h * m)


def point_in_box(pt: tuple[float, float], b: tuple[float, float, float, float]) -> bool:
    return b[0] <= pt[0] <= b[2] and b[1] <= pt[1] <= b[3]


def build_clothing_pocket_box(
    kps: np.ndarray | None, pbox: tuple[float, float, float, float], kp_conf: float = 0.25
) -> tuple[float, float, float, float]:
    """Zona de ropa/chaqueta para OBJETOS (pecho bajo a bolsillos inferiores)."""
    px1, py1, px2, py2 = pbox
    pw = max(1.0, px2 - px1)
    ph = max(1.0, py2 - py1)

    if kps is not None:
        sh_pts = [
            (float(kps[i, 0]), float(kps[i, 1]))
            for i in (KP_L_SHOULDER, KP_R_SHOULDER)
            if kps[i, 2] >= kp_conf and (kps[i, 0] > 0 or kps[i, 1] > 0)
        ]
        hip_pts = [
            (float(kps[i, 0]), float(kps[i, 1]))
            for i in (KP_L_HIP, KP_R_HIP)
            if kps[i, 2] >= kp_conf and (kps[i, 0] > 0 or kps[i, 1] > 0)
        ]
        if sh_pts:
            xs = [p[0] for p in sh_pts] + [p[0] for p in hip_pts]
            sh_y = float(np.mean([p[1] for p in sh_pts]))
            torso_w = max(max(xs) - min(xs), 0.38 * pw)
            cx = 0.5 * (min(xs) + max(xs))
            y_top = sh_y + 0.18 * ph
            y_bot = max(float(np.max([p[1] for p in hip_pts])) + 0.16 * ph, py2) if hip_pts else py2
            return (
                max(px1, cx - 0.62 * torso_w),
                min(y_top, py2 - 12.0),
                min(px2, cx + 0.62 * torso_w),
                min(py2, y_bot),
            )

    return (px1 + 0.14 * pw, py1 + 0.42 * ph, px2 - 0.14 * pw, py2)


def build_strict_pocket_zone(
    pbox: tuple[float, float, float, float], torso_box: tuple[float, float, float, float] | None
) -> tuple[float, float, float, float]:
    """Zona ESTRICTA de bolsillos (tercio inferior/cintura — excluye pecho y gestos altos)."""
    px1, py1, px2, py2 = pbox
    ph = max(1.0, py2 - py1)
    if torso_box is not None:
        tx1, ty1, tx2, ty2 = torso_box
        return (tx1, max(ty1 + 0.45 * (ty2 - ty1), py2 - 0.30 * ph), tx2, py2)
    pw = max(1.0, px2 - px1)
    return (px1 + 0.12 * pw, py2 - 0.28 * ph, px2 - 0.12 * pw, py2)


class ConcealmentVerifier:
    """Verificador multi-modelo (YOLO + RetailAction + Zenodo + PoseLift)."""

    def __init__(self, fps: float = 20.0) -> None:
        self.fps = max(5.0, float(fps))
        self.tracked_objects: dict[int, TrackedObjectState] = {}
        self.hand_mem: dict[int, PersonHandMemory] = {}
        self.cooldown_frames = max(60, int(round(self.fps * 5.0)))

    def reset(self) -> None:
        self.tracked_objects.clear()
        self.hand_mem.clear()

    def _detect_strict_wrist_zone(
        self,
        pbox: tuple[float, float, float, float],
        torso_box: tuple[float, float, float, float] | None,
        wrists: list[tuple[float, float]],
        bags: dict[int, tuple[str, tuple[float, float, float, float]]],
    ) -> str:
        for _, (bname, bbox) in bags.items():
            eb = expand_box(bbox, 0.25)
            if any(point_in_box(w, eb) for w in wrists):
                return bname

        pocket_box = build_strict_pocket_zone(pbox, torso_box)
        if any(point_in_box(w, pocket_box) for w in wrists):
            return "bolsillo/ropa"
        return ""

    def _is_arm_extended(
        self, pbox: tuple[float, float, float, float], kps: np.ndarray | None
    ) -> bool:
        if kps is None:
            return False
        sh_pts = [kps[i] for i in (KP_L_SHOULDER, KP_R_SHOULDER) if kps[i, 2] >= 0.30]
        w_pts = [kps[i] for i in (KP_L_WRIST, KP_R_WRIST) if kps[i, 2] >= 0.30]
        if not sh_pts or not w_pts:
            return False
        sh_x = float(np.mean([p[0] for p in sh_pts]))
        sh_w = (
            float(np.hypot(sh_pts[0][0] - sh_pts[1][0], sh_pts[0][1] - sh_pts[1][1]))
            if len(sh_pts) == 2
            else max(24.0, (pbox[2] - pbox[0]) * 0.45)
        )
        pdiag = box_diag(pbox)
        # Exige una extension clara del brazo (no un simple movimiento cerca del cuerpo)
        return any(abs(float(wp[0]) - sh_x) > max(1.25 * sh_w, 0.30 * pdiag) for wp in w_pts)

    def evaluate_frame(
        self,
        frame_idx: int,
        person_poses: dict[int, object],
        products_now: dict[int, tuple[str, tuple[float, float, float, float]]],
        bags: dict[int, tuple[str, tuple[float, float, float, float]]],
        visual_prob: float,
        visual_spike: float,
        pose_prob: float,
        retail_probs: dict[int, float] | None = None,
    ) -> list[ConcealmentEvent]:
        events: list[ConcealmentEvent] = []
        retail_probs = retail_probs or {}

        # 1. Rastrear productos reales detectados por YOLO
        for oid, (oname, obox) in products_now.items():
            oc = box_center(obox)
            tp = self.tracked_objects.get(oid)
            if tp is None:
                tp = TrackedObjectState(oid, oname, frame_idx, frame_idx, last_box=obox)
                self.tracked_objects[oid] = tp
            else:
                tp.last_seen_frame = frame_idx
                tp.visible_frames += 1
                tp.last_box = obox

            near_hand = False
            best_d = 999.0
            for pid, pinfo in person_poses.items():
                pdiag = box_diag(pinfo.box)
                kps = pinfo.keypoints
                if kps is not None:
                    for w_idx in (KP_L_WRIST, KP_R_WRIST):
                        if kps[w_idx, 2] >= 0.25 and (kps[w_idx, 0] > 0 or kps[w_idx, 1] > 0):
                            d = float(np.hypot(oc[0] - kps[w_idx, 0], oc[1] - kps[w_idx, 1])) / pdiag
                            if d <= 0.32 and d < best_d:
                                best_d = d
                                near_hand = True
                                tp.last_person_id = pid
                                tp.holding_wrist_idx = w_idx
                if not near_hand and point_in_box(oc, pinfo.box):
                    near_hand = True
                    tp.last_person_id = pid
            if near_hand:
                tp.manipulated_frames += 1

            bag_hit = ""
            for _, (bname, bbox) in bags.items():
                if point_in_box(oc, expand_box(bbox, 0.25)):
                    bag_hit = bname
                    break
            if bag_hit:
                tp.near_bag_frames += 1
                tp.last_zone_type = bag_hit
            elif tp.last_person_id in person_poses:
                tb = person_poses[tp.last_person_id].torso_box
                if tb is not None and point_in_box(oc, tb):
                    tp.near_pocket_frames += 1
                    tp.last_zone_type = "bolsillo/ropa"

        # 2. Memoria de interaccion por persona (RetailAction + zona estricta)
        person_wrist_zone: dict[int, str] = {}
        person_wrist_occluded: dict[int, bool] = {}

        for pid, pinfo in person_poses.items():
            hm = self.hand_mem.setdefault(pid, PersonHandMemory())
            w_zone = self._detect_strict_wrist_zone(pinfo.box, pinfo.torso_box, pinfo.wrists, bags)
            person_wrist_zone[pid] = w_zone

            if pinfo.wrists:
                hm.had_wrists_recently_frame = frame_idx
                if w_zone:
                    hm.last_wrist_in_zone = w_zone
                person_wrist_occluded[pid] = False
            else:
                person_wrist_occluded[pid] = (
                    (frame_idx - hm.had_wrists_recently_frame) <= 12 and bool(hm.last_wrist_in_zone)
                )

            if self._is_arm_extended(pinfo.box, pinfo.keypoints):
                hm.extended_streak += 1
                if hm.extended_streak >= 3:
                    hm.last_extended_frame = frame_idx
            else:
                hm.extended_streak = 0

            r_prob = float(retail_probs.get(pid, 0.0))
            if r_prob >= 0.62:
                hm.retail_take_streak += 1
                if hm.retail_take_streak >= 4:
                    hm.last_retail_take_frame = frame_idx
            else:
                hm.retail_take_streak = max(0, hm.retail_take_streak - 1)

            # Ruta C: consenso ESTRICTO de los 4 modelos (solo si RetailAction confirmo 'take'
            # + brazo extendido + insercion sostenida en bolso/bolsillo inferior + Zenodo/PoseLift)
            since_ext = frame_idx - hm.last_extended_frame
            since_take = frame_idx - hm.last_retail_take_frame
            has_recent_take = (1 <= since_take <= int(self.fps * 3.0)) and (1 <= since_ext <= int(self.fps * 3.0))

            if has_recent_take and w_zone in ("bolso", "mochila", "maleta"):
                hm.bag_after_take_streak += 1
            else:
                hm.bag_after_take_streak = max(0, hm.bag_after_take_streak - 1)

            if has_recent_take and (w_zone == "bolsillo/ropa" or person_wrist_occluded[pid]):
                hm.pocket_after_take_streak += 1
            else:
                hm.pocket_after_take_streak = max(0, hm.pocket_after_take_streak - 1)

            visual_corroborates = (visual_spike >= 0.12 and visual_prob >= 0.58)
            pose_corroborates = (pose_prob >= 0.38)
            can_alert = (frame_idx - hm.last_hand_alert_frame) >= self.cooldown_frames

            if can_alert and (visual_corroborates or pose_corroborates):
                models_ok = ["YOLO-Pose", "RetailAction"]
                if visual_corroborates:
                    models_ok.append("Zenodo")
                if pose_corroborates:
                    models_ok.append("PoseLift")

                if hm.bag_after_take_streak >= 8:
                    hm.last_hand_alert_frame = frame_idx
                    hm.bag_after_take_streak = 0
                    hm.last_retail_take_frame = -999999
                    conf = round(min(0.94, 0.72 + 0.12 * r_prob + 0.10 * visual_prob + 0.08 * pose_prob), 3)
                    events.append(
                        ConcealmentEvent(
                            rule="ruta_c_consenso_4_modelos",
                            alert_type=f"guardado_en_{w_zone}",
                            banner_text=f"OCULTAMIENTO VERIFICADO ({len(models_ok)} modelos): mano en {w_zone}",
                            zone=w_zone,
                            product="articulo_pequeno",
                            person_id=pid,
                            confidence=conf,
                            models_agreed=models_ok,
                        )
                    )
                elif hm.pocket_after_take_streak >= 10:
                    hm.last_hand_alert_frame = frame_idx
                    hm.pocket_after_take_streak = 0
                    hm.last_retail_take_frame = -999999
                    conf = round(min(0.92, 0.70 + 0.12 * r_prob + 0.10 * visual_prob + 0.08 * pose_prob), 3)
                    events.append(
                        ConcealmentEvent(
                            rule="ruta_c_consenso_4_modelos",
                            alert_type="guardado_en_bolsillo",
                            banner_text=f"OCULTAMIENTO VERIFICADO ({len(models_ok)} modelos): bolsillo/ropa",
                            zone="bolsillo/ropa",
                            product="articulo_pequeno",
                            person_id=pid,
                            confidence=conf,
                            models_agreed=models_ok,
                        )
                    )

        # 3. Evaluar productos reales desaparecidos (Ruta A y Ruta B)
        for oid, tp in list(self.tracked_objects.items()):
            missing_for = frame_idx - tp.last_seen_frame
            if missing_for > 60:
                del self.tracked_objects[oid]
                continue
            if tp.alerted or missing_for < 5 or missing_for > 24:
                continue
            if tp.visible_frames < 3 or tp.manipulated_frames < 2:
                continue
            if not person_poses:
                continue

            pid = tp.last_person_id if tp.last_person_id in person_poses else next(iter(person_poses))
            pinfo = person_poses[pid]
            w_zone = person_wrist_zone.get(pid, "")
            w_occ = person_wrist_occluded.get(pid, False)
            r_prob = float(retail_probs.get(pid, 0.0))

            # Ruta A: objeto confirmado dentro de bolso (>=1 frame) o bolsillo/ropa (>=2 frames) y desaparece
            if tp.near_bag_frames >= 1 or tp.near_pocket_frames >= 2:
                tp.alerted = True
                hm_p = self.hand_mem.setdefault(pid, PersonHandMemory())
                hm_p.last_hand_alert_frame = frame_idx
                hm_p.pocket_after_take_streak = 0
                hm_p.bag_after_take_streak = 0
                zone = tp.last_zone_type or "bolsillo/ropa"
                models_ok = ["YOLO-Track", "YOLO-Pose"]
                if r_prob >= 0.45:
                    models_ok.append("RetailAction")
                if visual_prob >= 0.55:
                    models_ok.append("Zenodo")
                if pose_prob >= 0.25:
                    models_ok.append("PoseLift")
                base = 0.88 if zone in ("bolso", "mochila", "maleta") else 0.84
                conf = round(min(0.98, base + 0.05 * r_prob + 0.05 * visual_prob + 0.04 * pose_prob), 3)
                events.append(
                    ConcealmentEvent(
                        rule="ruta_a_objeto_en_zona",
                        alert_type=f"guardado_{tp.class_name}->{zone}",
                        banner_text=f"OCULTAMIENTO: {tp.class_name} guardado en {zone}",
                        zone=zone,
                        product=tp.class_name,
                        person_id=pid,
                        confidence=conf,
                        models_agreed=models_ok,
                    )
                )
                continue

            # Ruta B: objeto desaparecio en la mano + mano entro a bolsillo inferior/bolso o se ocluyo
            holding_wrist_gone = False
            if tp.holding_wrist_idx is not None and pinfo.keypoints is not None:
                holding_wrist_gone = float(pinfo.keypoints[tp.holding_wrist_idx, 2]) < 0.18

            corroborated = (
                w_zone in ("bolso", "mochila", "maleta")
                or r_prob >= 0.45
                or visual_spike >= 0.08
                or pose_prob >= 0.28
            )
            if (w_zone or w_occ or holding_wrist_gone) and corroborated:
                oc = box_center(tp.last_box)
                if point_in_box(oc, expand_box(pinfo.box, 0.20)) or any(
                    point_in_box(oc, expand_box(bbox, 0.35)) for _, (_, bbox) in bags.items()
                ):
                    tp.alerted = True
                    hm_p = self.hand_mem.setdefault(pid, PersonHandMemory())
                    hm_p.last_hand_alert_frame = frame_idx
                    hm_p.pocket_after_take_streak = 0
                    hm_p.bag_after_take_streak = 0
                    zone = w_zone or tp.last_zone_type or "bolsillo/ropa"
                    models_ok = ["YOLO-Track", "YOLO-Pose"]
                    if r_prob >= 0.45:
                        models_ok.append("RetailAction")
                    if visual_spike >= 0.08:
                        models_ok.append("Zenodo")
                    if pose_prob >= 0.28:
                        models_ok.append("PoseLift")
                    conf = round(min(0.95, 0.80 + 0.06 * r_prob + 0.06 * visual_prob + 0.05 * pose_prob), 3)
                    events.append(
                        ConcealmentEvent(
                            rule="ruta_b_mano_a_bolsillo",
                            alert_type=f"guardado_{tp.class_name}->{zone}",
                            banner_text=f"OCULTAMIENTO: {tp.class_name} llevado a {zone}",
                            zone=zone,
                            product=tp.class_name,
                            person_id=pid,
                            confidence=conf,
                            models_agreed=models_ok,
                        )
                    )

        return events
