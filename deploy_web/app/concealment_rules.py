"""Verificador de guardado en bolsillos, ropa/chaqueta y bolsos/mochilas.

Funciona incluso en camaras de solo tren superior (sin ver pies ni piernas)
combinando tres rutas complementarias:
  - Ruta A: Producto visible -> manipulado -> desaparece tras entrar a bolsillo/ropa o bolso.
  - Ruta B: Producto sostenido en mano -> desaparece y la mano entra/baja al bolsillo,
            chaqueta o bolso (o la muneca se ocluye dentro de la prenda/bolso).
  - Ruta C: Objetos pequenos no-COCO -> mano extendida (tomando algo) seguida de
            entrada/ocultamiento deliberado en bolsillo/ropa o bolso/mochila.
"""

from __future__ import annotations

from dataclasses import dataclass, field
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
    near_zone_frames: int = 0
    last_box: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    last_zone_type: str = ""
    last_person_id: int | None = None
    holding_wrist_idx: int | None = None  # KP_L_WRIST o KP_R_WRIST
    alerted: bool = False


@dataclass
class PersonHandMemory:
    last_extended_frame: int = -999999
    extended_streak: int = 0
    pocket_after_extend_streak: int = 0
    bag_after_extend_streak: int = 0
    last_hand_alert_frame: int = -999999
    had_wrists_recently_frame: int = -999999
    last_wrist_in_zone: str = ""


@dataclass
class ConcealmentEvent:
    rule: str               # "ruta_a_objeto_en_zona" | "ruta_b_mano_a_bolsillo" | "ruta_c_gesto_guardado"
    alert_type: str         # ej. "guardado_botella->bolsillo/ropa"
    banner_text: str        # texto claro en espanol para el usuario
    zone: str               # "bolsillo/ropa" | "bolso" | "mochila" | "maleta"
    product: str            # nombre del producto o "objeto_no_identificado"
    person_id: int | None
    confidence: float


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
    """Construye la zona de pecho/chaqueta/bolsillos (funciona sin ver piernas/pies)."""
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
            x1, x2 = min(xs), max(xs)
            torso_w = max(x2 - x1, 0.42 * pw)
            cx = 0.5 * (x1 + x2)
            # Cubre desde justo debajo de los hombros hasta el borde inferior visible (bolsillos/cintura)
            y_top = sh_y + 0.06 * ph
            y_bot = (
                max(float(np.max([p[1] for p in hip_pts])) + 0.18 * ph, py2)
                if hip_pts
                else py2
            )
            return (
                max(px1 - 0.05 * pw, cx - 0.72 * torso_w),
                min(y_top, py2 - 10.0),
                min(px2 + 0.05 * pw, cx + 0.72 * torso_w),
                min(py2 + 0.05 * ph, y_bot),
            )

    return (px1 + 0.08 * pw, py1 + 0.25 * ph, px2 - 0.08 * pw, py2)


class ConcealmentVerifier:
    """Maquina de estados dedicada a confirmar guardado en bolsillos, ropa o bolsos."""

    def __init__(self, fps: float = 20.0) -> None:
        self.fps = max(5.0, float(fps))
        self.tracked_objects: dict[int, TrackedObjectState] = {}
        self.hand_mem: dict[int, PersonHandMemory] = {}
        self.cooldown_frames = max(35, int(round(self.fps * 3.5)))

    def reset(self) -> None:
        self.tracked_objects.clear()
        self.hand_mem.clear()

    def _detect_wrist_zone(
        self,
        pbox: tuple[float, float, float, float],
        torso_box: tuple[float, float, float, float] | None,
        wrists: list[tuple[float, float]],
        bags: dict[int, tuple[str, tuple[float, float, float, float]]],
    ) -> str:
        # 1. Bolso / mochila / maleta (prioridad)
        for _, (bname, bbox) in bags.items():
            eb = expand_box(bbox, 0.30)
            if any(point_in_box(w, eb) for w in wrists):
                return bname

        # 2. Zona de bolsillo / chaqueta / borde inferior de cintura
        px1, py1, px2, py2 = pbox
        ph = max(1.0, py2 - py1)
        lower_pocket_y = py2 - 0.22 * ph
        if torso_box is not None:
            tx1, ty1, tx2, ty2 = torso_box
            pocket_box = (tx1, ty1 + 0.10 * (ty2 - ty1), tx2, ty2)
            for wx, wy in wrists:
                if point_in_box((wx, wy), pocket_box):
                    return "bolsillo/ropa"
                if px1 <= wx <= px2 and wy >= lower_pocket_y:
                    return "bolsillo/ropa"
        return ""

    def _is_arm_extended(
        self, pbox: tuple[float, float, float, float], kps: np.ndarray | None
    ) -> bool:
        if kps is None:
            return False
        sh_pts = [kps[i] for i in (KP_L_SHOULDER, KP_R_SHOULDER) if kps[i, 2] >= 0.25]
        w_pts = [kps[i] for i in (KP_L_WRIST, KP_R_WRIST) if kps[i, 2] >= 0.25]
        if not sh_pts or not w_pts:
            return False
        sh_x = float(np.mean([p[0] for p in sh_pts]))
        sh_w = (
            float(np.hypot(sh_pts[0][0] - sh_pts[1][0], sh_pts[0][1] - sh_pts[1][1]))
            if len(sh_pts) == 2
            else max(20.0, (pbox[2] - pbox[0]) * 0.45)
        )
        pdiag = box_diag(pbox)
        return any(abs(float(wp[0]) - sh_x) > max(1.02 * sh_w, 0.24 * pdiag) for wp in w_pts)

    def evaluate_frame(
        self,
        frame_idx: int,
        person_poses: dict[int, object],
        products_now: dict[int, tuple[str, tuple[float, float, float, float]]],
        bags: dict[int, tuple[str, tuple[float, float, float, float]]],
        visual_prob: float,
        pose_prob: float,
    ) -> list[ConcealmentEvent]:
        events: list[ConcealmentEvent] = []

        # 1. Actualizar productos visibles y su relacion con manos y zonas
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
                        if kps[w_idx, 2] >= 0.22 and (kps[w_idx, 0] > 0 or kps[w_idx, 1] > 0):
                            d = float(np.hypot(oc[0] - kps[w_idx, 0], oc[1] - kps[w_idx, 1])) / pdiag
                            if d <= 0.34 and d < best_d:
                                best_d = d
                                near_hand = True
                                tp.last_person_id = pid
                                tp.holding_wrist_idx = w_idx
                if not near_hand and point_in_box(oc, expand_box(pinfo.box, 0.08)):
                    near_hand = True
                    tp.last_person_id = pid
            if near_hand:
                tp.manipulated_frames += 1

            zone_hit = ""
            for _, (bname, bbox) in bags.items():
                if point_in_box(oc, expand_box(bbox, 0.30)):
                    zone_hit = bname
                    break
            if not zone_hit and tp.last_person_id in person_poses:
                tb = person_poses[tp.last_person_id].torso_box
                if tb is not None and point_in_box(oc, tb):
                    zone_hit = "bolsillo/ropa"
            if zone_hit:
                tp.near_zone_frames += 1
                tp.last_zone_type = zone_hit

        # 2. Actualizar memoria de manos por persona (para Ruta B y Ruta C)
        person_wrist_zone: dict[int, str] = {}
        person_wrist_occluded: dict[int, bool] = {}

        for pid, pinfo in person_poses.items():
            hm = self.hand_mem.setdefault(pid, PersonHandMemory())
            w_zone = self._detect_wrist_zone(pinfo.box, pinfo.torso_box, pinfo.wrists, bags)
            person_wrist_zone[pid] = w_zone

            if pinfo.wrists:
                hm.had_wrists_recently_frame = frame_idx
                if w_zone:
                    hm.last_wrist_in_zone = w_zone
                person_wrist_occluded[pid] = False
            else:
                # Si la persona tenia manos visibles hace <15 frames y ahora desaparecen,
                # es una senal fuerte de mano metida dentro de chaqueta/bolsillo/bolso
                person_wrist_occluded[pid] = (frame_idx - hm.had_wrists_recently_frame) <= 15

            is_ext = self._is_arm_extended(pinfo.box, pinfo.keypoints)
            if is_ext:
                hm.extended_streak += 1
                if hm.extended_streak >= 2:
                    hm.last_extended_frame = frame_idx
            else:
                hm.extended_streak = 0

            # Ruta C: mano extendida (tomando algo) -> entra/baja a bolso o bolsillo en < 2.8s
            since_ext = frame_idx - hm.last_extended_frame
            within_seq = 1 <= since_ext <= int(self.fps * 2.8)

            if within_seq and w_zone in ("bolso", "mochila", "maleta"):
                hm.bag_after_extend_streak += 1
            else:
                hm.bag_after_extend_streak = max(0, hm.bag_after_extend_streak - 1)

            if within_seq and (w_zone == "bolsillo/ropa" or (person_wrist_occluded[pid] and hm.last_wrist_in_zone == "bolsillo/ropa")):
                hm.pocket_after_extend_streak += 1
            else:
                hm.pocket_after_extend_streak = max(0, hm.pocket_after_extend_streak - 1)

            can_hand_alert = (frame_idx - hm.last_hand_alert_frame) >= self.cooldown_frames
            if can_hand_alert and hm.bag_after_extend_streak >= 5:
                hm.last_hand_alert_frame = frame_idx
                hm.bag_after_extend_streak = 0
                hm.last_extended_frame = -999999
                conf = round(min(0.92, 0.74 + 0.12 * visual_prob + 0.10 * pose_prob), 3)
                events.append(
                    ConcealmentEvent(
                        rule="ruta_c_gesto_guardado",
                        alert_type=f"guardado_en_{w_zone}",
                        banner_text=f"POSIBLE OCULTAMIENTO: mano guardando en {w_zone}",
                        zone=w_zone,
                        product="articulo_no_identificado",
                        person_id=pid,
                        confidence=conf,
                    )
                )
            elif can_hand_alert and hm.pocket_after_extend_streak >= 6:
                hm.last_hand_alert_frame = frame_idx
                hm.pocket_after_extend_streak = 0
                hm.last_extended_frame = -999999
                conf = round(min(0.90, 0.72 + 0.12 * visual_prob + 0.10 * pose_prob), 3)
                events.append(
                    ConcealmentEvent(
                        rule="ruta_c_gesto_guardado",
                        alert_type="guardado_en_bolsillo",
                        banner_text="POSIBLE OCULTAMIENTO: mano guardando en bolsillo/ropa",
                        zone="bolsillo/ropa",
                        product="articulo_no_identificado",
                        person_id=pid,
                        confidence=conf,
                    )
                )

        # 3. Evaluar productos desaparecidos (Ruta A y Ruta B)
        for oid, tp in list(self.tracked_objects.items()):
            missing_for = frame_idx - tp.last_seen_frame
            if missing_for > 60:
                del self.tracked_objects[oid]
                continue
            if tp.alerted or missing_for < 4 or missing_for > 24:
                continue
            if tp.visible_frames < 2 or tp.manipulated_frames < 1:
                continue
            if not person_poses:
                continue

            pid = tp.last_person_id if tp.last_person_id in person_poses else next(iter(person_poses))
            pinfo = person_poses[pid]
            w_zone = person_wrist_zone.get(pid, "")
            w_occ = person_wrist_occluded.get(pid, False)

            # Ruta A: el propio objeto fue visto en la zona de bolsillo/ropa o bolso antes de desaparecer
            if tp.near_zone_frames >= 1 and missing_for >= 4:
                tp.alerted = True
                hm_p = self.hand_mem.setdefault(pid, PersonHandMemory())
                hm_p.last_hand_alert_frame = frame_idx
                hm_p.pocket_after_extend_streak = 0
                hm_p.bag_after_extend_streak = 0
                hm_p.last_extended_frame = -999999
                zone = tp.last_zone_type or "bolsillo/ropa"
                zone_bonus = 0.88 if zone in ("bolso", "mochila", "maleta") else 0.84
                conf = round(min(0.98, zone_bonus + 0.08 * visual_prob + 0.06 * pose_prob), 3)
                events.append(
                    ConcealmentEvent(
                        rule="ruta_a_objeto_en_zona",
                        alert_type=f"guardado_{tp.class_name}->{zone}",
                        banner_text=f"POSIBLE OCULTAMIENTO: {tp.class_name} guardado en {zone}",
                        zone=zone,
                        product=tp.class_name,
                        person_id=pid,
                        confidence=conf,
                    )
                )
                continue

            # Ruta B: el objeto desaparecio en la mano y la mano entro/bajo al bolsillo/bolso o se ocluyo ahi
            holding_wrist_gone = False
            if tp.holding_wrist_idx is not None and pinfo.keypoints is not None:
                holding_wrist_gone = float(pinfo.keypoints[tp.holding_wrist_idx, 2]) < 0.18

            if w_zone or w_occ or holding_wrist_gone:
                # Confirmar que la ultima posicion del objeto no estaba muy lejos de la persona
                oc = box_center(tp.last_box)
                if point_in_box(oc, expand_box(pinfo.box, 0.25)) or any(
                    point_in_box(oc, expand_box(bbox, 0.40)) for _, (_, bbox) in bags.items()
                ):
                    tp.alerted = True
                    hm_p = self.hand_mem.setdefault(pid, PersonHandMemory())
                    hm_p.last_hand_alert_frame = frame_idx
                    hm_p.pocket_after_extend_streak = 0
                    hm_p.bag_after_extend_streak = 0
                    hm_p.last_extended_frame = -999999
                    zone = w_zone or tp.last_zone_type or "bolsillo/ropa"
                    conf = round(min(0.95, 0.80 + 0.10 * visual_prob + 0.06 * pose_prob), 3)
                    events.append(
                        ConcealmentEvent(
                            rule="ruta_b_mano_a_bolsillo",
                            alert_type=f"guardado_{tp.class_name}->{zone}",
                            banner_text=f"POSIBLE OCULTAMIENTO: {tp.class_name} llevado a {zone}",
                            zone=zone,
                            product=tp.class_name,
                            person_id=pid,
                            confidence=conf,
                        )
                    )

        return events
