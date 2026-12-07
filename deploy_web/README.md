# Ocultamiento Vision — Módulo Web Autocontenido (`deploy_web`)

Esta carpeta contiene **únicamente lo necesario para producción/integración web** (~12 MB incluyendo los 4 modelos entrenados). **No** incluye los datasets crudos ni los scripts de entrenamiento.

> **Nota clave de arquitectura:** la cámara UVC (o cámara IP RTSP) y los modelos en GPU corren en este microservicio Python (`app/server.py`), y tu **web real** (React, Next.js, Vue, Angular, PHP, HTML) se conecta a él por HTTP/CORS para mostrar el video en vivo (`/video_feed`), la acción actual (`/api/status`) y las alertas con foto de evidencia (`/api/alerts` + `/evidence/...`).

---

## 1. Qué contiene esta carpeta

```text
deploy_web/
├── app/
│   ├── server.py               # Servidor HTTP/MJPEG + API REST con CORS
│   ├── vision_engine.py        # Motor de inferencia (consenso de 4 modelos)
│   ├── concealment_rules.py    # Reglas multi-modelo para bolsillos, ropa y bolsos
│   ├── retail_interaction.py   # Clasificador de interacción mano-producto (RetailAction)
│   ├── pose_anomaly.py         # Anomalía postural SOLO tren superior (PoseLift)
│   └── static/index.html       # Interfaz lista para abrir o incrustar en <iframe>
├── examples/
│   └── integracion_web_real.html  # Ejemplo mínimo de consumo desde otra web por CORS
├── models/
│   ├── yolo11n.pt
│   ├── yolo11n-pose.pt
│   ├── retailaction_interaction/  # Clasificador de interacción (0.91 ROC-AUC en test)
│   ├── poselift_upper_body/       # Autoencoder solo tren superior (sin pies)
│   └── zenodo_baseline/           # Clasificador visual temporal (1D-CNN)
├── requirements.txt
├── run_server.bat
└── README.md
```

---

## 2. Cómo llevarlo a tu repositorio web real

1. **Copia solo la carpeta `deploy_web/`** dentro de tu repositorio (por ejemplo, renómbrala a `vision-service/` junto a tu `frontend/` y `backend/`).
   - El tamaño total es de **~12 MB** (cabe directo en Git sin necesidad de subir datasets de 35 GB).
   - El archivo `.gitignore` ya excluye `.venv/` y `runtime_data/` (evidencias temporales).
2. **Crea el entorno virtual e instala dependencias** dentro de esa carpeta en la máquina que tiene la cámara y la GPU NVIDIA:
   ```powershell
   cd vision-service
   python -m venv .venv
   .\.venv\Scripts\pip.exe install -r requirements.txt
   ```
   *(Si el servidor destino **no tiene GPU NVIDIA**, cambia las 2 líneas de `torch`/`torchvision` en `requirements.txt` por `torch` y `torchvision` normales de CPU).*
3. **Inicia el servicio:**
   ```powershell
   .\.venv\Scripts\python.exe -u app\server.py --source 0 --port 8080 --cors-origin *
   ```
   - Para cámara IP / CCTV en tienda, reemplaza `--source 0` por tu stream RTSP:
     ```powershell
     .\.venv\Scripts\python.exe -u app\server.py --source "rtsp://usuario:clave@192.168.1.50:554/stream1" --port 8080
     ```
   - En producción, restringe `--cors-origin` al dominio de tu web (p. ej. `--cors-origin "https://mi-tienda.com"`).

---

## 3. Cómo integrarlo en tu web real (2 opciones)

### Opción A — Incrustar el monitor completo en 1 línea (`<iframe>`)
```html
<iframe
  src="http://IP_DEL_SERVIDOR_IA:8080"
  style="width: 100%; height: 760px; border: 0; border-radius: 12px;"
></iframe>
```

### Opción B — Integrarlo dentro de tus propios componentes (React / Next.js / Vue / HTML)

Revisa el ejemplo funcional en `examples/integracion_web_real.html`. En React/Next.js basta con:

```tsx
const API = "http://127.0.0.1:8080"; // o tu variable NEXT_PUBLIC_VISION_API

// 1. Video en vivo con detecciones:
<img src={`${API}/video_feed`} alt="Cámara IA" />

// 2. Consultar acción actual y riesgo (cada 300-500 ms):
const status = await fetch(`${API}/api/status`).then(r => r.json());
// status.main_action  -> "Sosteniendo / manipulando botella"
// status.action_level -> "normal" | "info" | "warn" | "alert"
// status.fused_risk   -> 0.0 .. 1.0
// status.pose_prob    -> 0.0 .. 1.0 (solo tren superior, sin pies)

// 3. Consultar alertas con foto de evidencia:
const { alerts } = await fetch(`${API}/api/alerts`).then(r => r.json());
// Cada alerta incluye: id, alert_type, timestamp_utc, confidence, evidence_url ("/evidence/...")
```

---

## 4. Referencia de API y variables de entorno

### Endpoints disponibles
| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/` | Dashboard web standalone |
| `GET` | `/video_feed` | Stream MJPEG anotado en tiempo real |
| `GET` | `/api/health` | Verificación de salud (`ok`, `device`, `fps`, `models`) |
| `GET` | `/api/status` | Acción actual, nivel, riesgos, conteos e historial |
| `GET` | `/api/alerts` | Alertas registradas con `evidence_url` |
| `GET` | `/evidence/<archivo.jpg>` | Fotograma JPEG guardado al dispararse una alerta |
| `POST` | `/api/action?cmd=...` | `toggle_mirror`, `toggle_pause`, `snapshot`, `clear_log`, `set_threshold&value=0.65` |

### Variables de entorno (o flags CLI equivalentes)
- `VISION_SOURCE` (`--source`): `"0"` (cámara UVC), ruta `.mp4` o URL `rtsp://...`
- `VISION_HOST` (`--host`): `"0.0.0.0"` (escucha en red local)
- `VISION_PORT` (`--port`): `8080`
- `VISION_CORS_ORIGIN` (`--cors-origin`): `"*"` (o `"https://tu-web.com"`)
- `VISION_ALERT_THRESH` (`--alert-thresh`): `0.72` (umbral de alerta combinada)
- `VISION_POSE_WEIGHT` (`--pose-weight`): `0.20` (peso reducido de PoseLift tren superior)
- `VISION_POSE_SENSITIVITY` (`--pose-sensitivity`): `0.55` (calibración conservadora)

> **Importante para HTTPS:** si tu web real corre en `https://...`, los navegadores bloquean llamadas a `http://` (Mixed Content). Coloca un proxy inverso con TLS (Nginx / Caddy / Cloudflare Tunnel) delante de `http://127.0.0.1:8080` para exponerlo como `https://vision.tu-dominio.com`.
