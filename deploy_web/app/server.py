"""Servidor HTTP/MJPEG + API REST con CORS para integrar Ocultamiento Vision en una web real.

Endpoints:
  GET  /                     Interfaz web standalone (embebible en <iframe>)
  GET  /video_feed           Stream MJPEG en vivo con detecciones
  GET  /api/health           Estado del servicio y GPU
  GET  /api/status           Telemetria en vivo (accion actual, riesgos, conteos, historial)
  GET  /api/alerts           Listado JSON de alertas con URL a imagen de evidencia
  GET  /evidence/<archivo>   Imagen JPEG de evidencia capturada
  POST /api/action?cmd=...   Controles: toggle_mirror, toggle_pause, snapshot, clear_log, set_threshold
"""

from __future__ import annotations

import argparse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import threading
import time
import urllib.parse

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from app.vision_engine import VisionEngine


STATIC_INDEX = BASE_DIR / "app" / "static" / "index.html"


def make_handler(engine: VisionEngine, cors_origin: str):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

        def _send_cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", cors_origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

        def _send_json(self, payload: dict, status: HTTPStatus = HTTPStatus.OK) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors()
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path in ("/", "/index.html"):
                body = STATIC_INDEX.read_bytes()
                self.send_response(HTTPStatus.OK)
                self._send_cors()
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if path == "/api/health":
                with engine.lock:
                    st = dict(engine.status)
                self._send_json({
                    "ok": True,
                    "ready": st.get("ready", False),
                    "camera_connected": st.get("camera_connected", False),
                    "source": st.get("source"),
                    "device": st["device"],
                    "fps": st["fps"],
                    "pose_mode": st["pose_mode"],
                    "models": st["models"],
                })
                return

            if path == "/api/status":
                with engine.lock:
                    st = dict(engine.status)
                self._send_json(st)
                return

            if path == "/api/alerts":
                with engine.lock:
                    items = list(engine.alerts)
                self._send_json({"count": len(items), "alerts": items})
                return

            if path.startswith("/evidence/"):
                fname = Path(path.replace("/evidence/", "", 1)).name
                fpath = engine.evidence_dir / fname
                if not fpath.is_file():
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
                body = fpath.read_bytes()
                self.send_response(HTTPStatus.OK)
                self._send_cors()
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if path == "/video_feed":
                self.send_response(HTTPStatus.OK)
                self._send_cors()
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                try:
                    while engine.running:
                        with engine.lock:
                            frame_bytes = engine.latest_jpeg
                        if frame_bytes is None:
                            time.sleep(0.05)
                            continue
                        self.wfile.write(
                            b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                            + str(len(frame_bytes)).encode()
                            + b"\r\n\r\n"
                            + frame_bytes
                            + b"\r\n"
                        )
                        time.sleep(0.04)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return
                return

            self.send_error(HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/action":
                qs = urllib.parse.parse_qs(parsed.query)
                cmd = qs.get("cmd", [""])[0]
                val = qs.get("value", [""])[0]
                msg = engine.handle_command(cmd, val)
                self._send_json({"ok": True, "message": msg})
                return
            self.send_error(HTTPStatus.NOT_FOUND)

    return Handler


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Servidor web de Ocultamiento Vision (API + MJPEG + CORS)")
    p.add_argument("--source", default=os.getenv("VISION_SOURCE", "auto"), help="Indice de camara UVC ('auto' para autodeteccion, '0', etc.), ruta de video o URL RTSP.")
    p.add_argument("--host", default=os.getenv("VISION_HOST", "0.0.0.0"))
    p.add_argument("--port", type=int, default=int(os.getenv("VISION_PORT", "8080")))
    p.add_argument("--cors-origin", default=os.getenv("VISION_CORS_ORIGIN", "*"))
    p.add_argument("--device", default=os.getenv("VISION_DEVICE", "auto"))
    p.add_argument("--conf", type=float, default=float(os.getenv("VISION_CONF", "0.25")))
    p.add_argument("--alert-thresh", type=float, default=float(os.getenv("VISION_ALERT_THRESH", "0.72")))
    p.add_argument("--pose-weight", type=float, default=float(os.getenv("VISION_POSE_WEIGHT", "0.20")))
    p.add_argument("--pose-sensitivity", type=float, default=float(os.getenv("VISION_POSE_SENSITIVITY", "0.55")))
    p.add_argument("--no-mirror", action="store_true")
    return p.parse_args()


def main() -> None:
    args = parse_args()
    engine = VisionEngine(
        base_dir=BASE_DIR,
        source=args.source,
        device=args.device,
        conf=args.conf,
        alert_thresh=args.alert_thresh,
        pose_weight=args.pose_weight,
        pose_sensitivity=args.pose_sensitivity,
        mirror=not args.no_mirror,
    )
    worker = threading.Thread(target=engine.run_loop, daemon=True)
    worker.start()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(engine, args.cors_origin))
    print(f"[Server] Escuchando en http://127.0.0.1:{args.port} (CORS={args.cors_origin})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        engine.running = False
        server.server_close()


if __name__ == "__main__":
    main()
