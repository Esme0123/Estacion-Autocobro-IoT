import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Camera,
  Cpu,
  DoorClosed,
  Eye,
  Gauge,
  LockKeyhole,
  Power,
  Radio,
  RefreshCw,
  Scale,
  Settings,
  ShieldCheck,
  Unlock,
  Wifi,
  WifiOff
} from 'lucide-react'
import { supabase, getSensorReadingsFromDB, insertSensorReading } from '../supabaseClient'
import { formatExactDateTimeLaPaz, getRelativeTime, parseMagneticState } from '../utils/sensorAnalytics'
import SplitFlapText from './SplitFlapText'
import GlassIcon from './GlassIcon'
import TiltGlare from './TiltGlare'
import './ManagerStationsView.css'

const STATION_ID = 'CAJA_IOT_01'
const DEFAULT_VISION_API_URL =
  (import.meta.env.VITE_VISION_API_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '')
const LEGACY_VISION_URL_STORAGE_KEY = 'vision_api_url'
const VISION_ALERT_THRESHOLD = 0.72

const STATION_DEFAULT_VISION_URLS = {
  CAJA_IOT_01: DEFAULT_VISION_API_URL,
  CAJA_IOT_02: (import.meta.env.VITE_VISION_API_URL_CAJA_02 || '').replace(/\/+$/, ''),
  CAJA_IOT_03: (import.meta.env.VITE_VISION_API_URL_CAJA_03 || '').replace(/\/+$/, '')
}

const DEVICE_NUM_TO_STATION = {
  1: 'CAJA_IOT_01',
  2: 'CAJA_IOT_02',
  3: 'CAJA_IOT_03'
}

function playVisionBeep(freq = 260, type = 'sawtooth', duration = 0.2) {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext
    if (!AudioContext) return
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = type
    osc.frequency.setValueAtTime(freq, ctx.currentTime)
    gain.gain.setValueAtTime(0.12, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + duration)
  } catch {}
}

function getStationStorageKey(stationId) {
  return `vision_api_url_${stationId}`
}

function resolveInitialVisionUrl(stationId) {
  const fallback = STATION_DEFAULT_VISION_URLS[stationId] || ''
  try {
    const saved = localStorage.getItem(getStationStorageKey(stationId))
    if (saved !== null) return saved.trim().replace(/\/+$/, '')
    if (stationId === STATION_ID) {
      const legacy = localStorage.getItem(LEGACY_VISION_URL_STORAGE_KEY)
      if (legacy) return legacy.trim().replace(/\/+$/, '')
    }
  } catch {}
  return fallback
}

function resolveStationIdFromReading(reading) {
  const metaStation = reading?.metadata?.station_id
  if (typeof metaStation === 'string' && metaStation.trim()) return metaStation.trim()
  const devNum = Number(reading?.device_id)
  if (DEVICE_NUM_TO_STATION[devNum]) return DEVICE_NUM_TO_STATION[devNum]
  return STATION_ID
}

function VisionRiskBar({ label, value, tone = 'coral' }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100)
  return (
    <div className={`vision-risk-bar tone-${tone}`}>
      <div className="vision-risk-head">
        <span>{label}</span>
        <strong>{pct}%</strong>
      </div>
      <div
        className="vision-risk-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={label}
      >
        <div className="vision-risk-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

function StationVisionPanel({
  station,
  unlockSignal,
  onVisionSensorChange,
  onVisionAlert,
  onToast
}) {
  const defaultUrl = STATION_DEFAULT_VISION_URLS[station.id] || ''
  const [visionApiUrl, setVisionApiUrl] = useState(() => resolveInitialVisionUrl(station.id))
  const [visionUrlInput, setVisionUrlInput] = useState(() => resolveInitialVisionUrl(station.id))
  const [showVisionConfig, setShowVisionConfig] = useState(false)
  const [visionStatus, setVisionStatus] = useState(null)
  const [visionAlerts, setVisionAlerts] = useState([])
  const [latestAlert, setLatestAlert] = useState(null)
  const [visionOnline, setVisionOnline] = useState(false)
  const [showFeed, setShowFeed] = useState(() => Boolean(resolveInitialVisionUrl(station.id)))
  const [videoError, setVideoError] = useState(false)
  const [feedNonce, setFeedNonce] = useState(0)
  const [visionAlertDismissed, setVisionAlertDismissed] = useState(false)

  const lastVisionAlertRef = useRef(false)
  const prevCameraReadyRef = useRef(false)

  const hasUrl = Boolean(visionApiUrl)
  const isModelReady = visionStatus?.ready !== false
  const isCameraConnected = visionStatus?.camera_connected !== false
  const isStreamReady = visionOnline && isModelReady && isCameraConnected
  const fusedRisk = visionStatus?.fused_risk ?? 0
  const poseProb = visionStatus?.pose_prob ?? 0
  const visionFps = Number(visionStatus?.fps ?? 0)
  const visionAction = visionStatus?.main_action || (hasUrl ? 'EN ESPERA' : 'SIN CAMARA')
  const isVisionAlert =
    visionStatus?.action_level === 'alert' || fusedRisk >= VISION_ALERT_THRESHOLD
  const visionRiskPct = Math.round(Math.min(1, Math.max(0, fusedRisk)) * 100)

  // Polling silencioso del microservicio de Visión IA de esta caja
  useEffect(() => {
    if (!visionApiUrl) {
      setVisionOnline(false)
      setVisionStatus(null)
      lastVisionAlertRef.current = false
      prevCameraReadyRef.current = false
      return undefined
    }

    let cancelled = false
    let timer = null

    async function pollVisionStatus() {
      try {
        const res = await fetch(`${visionApiUrl}/api/status`, { cache: 'no-store' })
        if (!res.ok) throw new Error('vision-status')
        const data = await res.json()
        if (cancelled) return
        setVisionStatus(data)
        setVisionOnline(true)
      } catch {
        if (cancelled) return
        setVisionOnline(false)
        setVisionStatus(null)
        lastVisionAlertRef.current = false
      } finally {
        if (!cancelled) timer = setTimeout(pollVisionStatus, 450)
      }
    }

    pollVisionStatus()

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [visionApiUrl])

  // Sincronizar el chip de sensor vision_ia de la estación
  useEffect(() => {
    const nextState = isStreamReady ? 'activo' : 'espera'
    onVisionSensorChange(station.id, nextState)
  }, [station.id, isStreamReady, onVisionSensorChange])

  // Auto-conectar el stream MJPEG apenas la cámara IA esté lista
  useEffect(() => {
    if (isStreamReady && !prevCameraReadyRef.current) {
      setVideoError(false)
      setFeedNonce((n) => n + 1)
    }
    prevCameraReadyRef.current = isStreamReady
  }, [isStreamReady])

  // Reintento automático si el stream falló mientras el servicio terminaba de iniciar
  useEffect(() => {
    if (!showFeed || !videoError || !isStreamReady) return undefined
    const retry = setTimeout(() => {
      setVideoError(false)
      setFeedNonce((n) => n + 1)
    }, 1500)
    return () => clearTimeout(retry)
  }, [showFeed, videoError, isStreamReady])

  // Al dispararse una nueva alerta: evidencia + beep + registro en Supabase + alerta en la tarjeta
  useEffect(() => {
    if (!visionStatus || !visionApiUrl) return

    if (visionStatus.action_level !== 'alert') {
      lastVisionAlertRef.current = false
      return
    }

    if (lastVisionAlertRef.current) return
    lastVisionAlertRef.current = true
    playVisionBeep(260, 'sawtooth', 0.2)
    onVisionAlert(station.id, visionStatus)

    let cancelled = false
    ;(async () => {
      let evidenceUrl = null
      try {
        const res = await fetch(`${visionApiUrl}/api/alerts`, { cache: 'no-store' })
        if (res.ok) {
          const data = await res.json()
          const items = Array.isArray(data?.alerts) ? data.alerts : []
          if (!cancelled) {
            setVisionAlerts(items)
            setLatestAlert(items[0] || null)
          }
          evidenceUrl = items[0]?.evidence_url || null
        }
      } catch {}

      if (cancelled) return

      await insertSensorReading({
        sensor_type: 'vision_ia',
        numeric_value: Math.round((visionStatus.fused_risk || 0) * 100),
        device_id: station.deviceNum || 1,
        metadata: {
          station_id: station.id,
          origen: 'yolo11_poselift',
          accion: visionStatus.main_action,
          pose_prob: visionStatus.pose_prob,
          evidence_url: evidenceUrl
        }
      })
    })()

    return () => {
      cancelled = true
    }
  }, [visionStatus?.action_level, visionApiUrl, station.id, station.deviceNum, onVisionAlert])

  // Si la alerta baja, se rearma la vigilancia para una próxima detección
  useEffect(() => {
    if (!isVisionAlert) setVisionAlertDismissed(false)
  }, [isVisionAlert])

  // Si el gerente desbloquea la caja desde la botonera, descartar el banner visual
  useEffect(() => {
    if (unlockSignal > 0 && isVisionAlert) {
      setVisionAlertDismissed(true)
    }
  }, [unlockSignal, isVisionAlert])

  function saveVisionUrl(event) {
    event.preventDefault()
    const cleaned = visionUrlInput.trim().replace(/\/+$/, '')
    setVisionApiUrl(cleaned)
    setVisionUrlInput(cleaned)
    setShowVisionConfig(false)
    setVideoError(false)
    setVisionStatus(null)
    setVisionOnline(false)
    setShowFeed(Boolean(cleaned))
    setFeedNonce((n) => n + 1)
    lastVisionAlertRef.current = false
    prevCameraReadyRef.current = false
    try {
      localStorage.setItem(getStationStorageKey(station.id), cleaned)
    } catch {}
    onToast(
      cleaned
        ? `✓ ${station.id}: URL de Cámara IA actualizada`
        : `${station.id}: Cámara IA desasignada`
    )
  }

  function resetVisionUrl() {
    setVisionUrlInput(defaultUrl)
    setVisionApiUrl(defaultUrl)
    setShowVisionConfig(false)
    setVideoError(false)
    setVisionStatus(null)
    setVisionOnline(false)
    setShowFeed(Boolean(defaultUrl))
    setFeedNonce((n) => n + 1)
    lastVisionAlertRef.current = false
    prevCameraReadyRef.current = false
    try {
      localStorage.removeItem(getStationStorageKey(station.id))
      if (station.id === STATION_ID) {
        localStorage.removeItem(LEGACY_VISION_URL_STORAGE_KEY)
      }
    } catch {}
    onToast(`↺ ${station.id}: URL de Cámara IA restaurada`)
  }

  function toggleVisionFeed() {
    setShowFeed((prev) => {
      if (!prev) {
        setVideoError(false)
        setFeedNonce((n) => n + 1)
      }
      return !prev
    })
  }

  const statusPillLabel = !hasUrl
    ? '○ Sin cámara asignada'
    : !visionOnline
      ? '○ Conectando servicio IA...'
      : !isModelReady
        ? '● Cargando modelos IA...'
        : !isCameraConnected
          ? '○ Buscando cámara conectada...'
          : `● IA Activa (${visionFps.toFixed(1)} FPS)`

  return (
    <div className="station-vision-card">
      <div className="vision-card-head">
        <div className="vision-title-group">
          <GlassIcon icon={Eye} color={isVisionAlert ? 'coral' : 'mint'} size="sm" label={`Visión IA ${station.id}`} />
          <div className="vision-title-copy">
            <h3 className="vision-panel-title">Visión Artificial · Anti-Ocultamiento</h3>
            <span className={`vision-status-pill ${isStreamReady ? 'online' : 'offline'}`}>
              {statusPillLabel}
            </span>
          </div>
        </div>

        <div className="vision-head-actions">
          <button
            type="button"
            className="vision-icon-btn"
            onClick={() => {
              setShowVisionConfig((prev) => !prev)
              setVisionUrlInput(visionApiUrl)
            }}
            title={`Configurar URL de cámara IA para ${station.id}`}
          >
            <Settings size={13} />
            <span>URL</span>
          </button>
          <button
            type="button"
            className="vision-icon-btn"
            onClick={toggleVisionFeed}
            disabled={!hasUrl}
            title={hasUrl ? 'Mostrar u ocultar cámara en vivo' : 'Configure una URL de cámara para esta caja'}
          >
            <Camera size={13} />
            <span>{showFeed ? 'Ocultar' : 'Ver Cámara'}</span>
          </button>
        </div>
      </div>

      {showVisionConfig && (
        <form className="vision-url-config" onSubmit={saveVisionUrl}>
          <input
            type="url"
            value={visionUrlInput}
            onChange={(e) => setVisionUrlInput(e.target.value)}
            placeholder="http://127.0.0.1:8080"
            spellCheck={false}
          />
          <button type="submit" className="vision-url-save">Guardar</button>
          <button type="button" className="vision-url-reset" onClick={resetVisionUrl}>
            Restaurar
          </button>
        </form>
      )}

      {isVisionAlert && (
        <div className={`vision-alert-banner ${visionAlertDismissed ? 'dismissed' : ''}`}>
          <AlertTriangle size={18} className="vision-alert-icon" />
          <div className="vision-alert-copy">
            <strong>⚠️ ALERTA IA ({station.id}): Posible ocultamiento detectado</strong>
            <span>
              Riesgo {visionRiskPct}% · {visionAction}
              {visionAlerts.length > 0 ? ` · ${visionAlerts.length} alerta(s)` : ''}
              {latestAlert?.evidence_url ? ' · Evidencia guardada' : ''}
            </span>
          </div>
          <button
            type="button"
            className="vision-alert-dismiss"
            onClick={() => {
              setVisionAlertDismissed(true)
              onToast(`✓ ${station.id}: Alerta de visión verificada`)
            }}
          >
            Verificar / Descartar
          </button>
        </div>
      )}

      {showFeed && hasUrl && (
        <div className="vision-feed-frame">
          {!isStreamReady || videoError ? (
            <div className="vision-feed-placeholder">
              <Camera size={26} />
              <p>
                {!visionOnline
                  ? 'Iniciando servicio de cámara IA...'
                  : !isModelReady
                    ? 'Cargando modelos YOLO11 + Pose...'
                    : !isCameraConnected
                      ? 'Buscando cámara conectada...'
                      : 'Reconectando transmisión en vivo...'}
              </p>
              <span>
                {visionOnline
                  ? `Conectado a ${visionApiUrl}`
                  : `Esperando microservicio en ${visionApiUrl}`}
              </span>
            </div>
          ) : (
            <img
              key={`${visionApiUrl}-${feedNonce}`}
              src={`${visionApiUrl}/video_feed?t=${feedNonce}`}
              alt={`Cámara Visión Artificial ${station.id}`}
              onError={() => setVideoError(true)}
            />
          )}
        </div>
      )}

      <div className="vision-telemetry">
        <div className="vision-action-row">
          <span className="vision-action-label">Acción detectada</span>
          <SplitFlapText
            text={visionAction}
            size="sm"
            variant={isVisionAlert ? 'coral' : 'mint'}
            className="vision-action-flap"
            ariaLabel={`Acción detectada por IA en ${station.id}: ${visionAction}`}
          />
        </div>

        <div className="vision-risk-bars">
          <VisionRiskBar label="Riesgo Combinado" value={fusedRisk} tone="coral" />
          <VisionRiskBar label="Anomalía Tren Superior" value={poseProb} tone="peach" />
        </div>
      </div>

      <p className="vision-footnote">
        {!hasUrl
          ? 'Sin cámara IA asignada a esta caja. Pulse "URL" para enlazar una cámara.'
          : isStreamReady
            ? `Cámara #${visionStatus?.source ?? 'auto'} activa en ${visionApiUrl}.`
            : `Esperando conexión automática en ${visionApiUrl}.`}
      </p>
    </div>
  )
}

const SENSOR_META = {
  rc522: { label: 'RC522', name: 'Lector RFID', Icon: Radio },
  hx711: { label: 'HX711', name: 'Báscula', Icon: Scale },
  proximidad: { label: 'Proximidad IR', name: 'Proximidad', Icon: Activity },
  magnetico: { label: 'Magnético', name: 'Puerta', Icon: DoorClosed },
  vision_ia: { label: 'Visión IA', name: 'Anti-Ocultamiento', Icon: Eye }
}

const STATUS_META = {
  libre: { label: 'Libre', className: 'libre' },
  escaneando: { label: 'Escaneando', className: 'escaneando' },
  alerta: { label: 'Alerta Anti-Fraude', className: 'alerta' },
  pagando: { label: 'Pagando', className: 'pagando' },
  en_espera: { label: 'En espera', className: 'espera' }
}

function normalizeSensorType(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (raw === 'weight') return 'hx711'
  if (raw === 'infrarrojo' || raw === 'ir') return 'proximidad'
  return raw
}

function buildInitialStations() {
  return [
    {
      id: STATION_ID,
      deviceNum: 1,
      name: 'Caja 1 · Pasillo Central',
      status: 'libre',
      weight: 0,
      lastTag: null,
      lastActivity: null,
      presence: false,
      doorOpen: false,
      sensors: { rc522: 'activo', hx711: 'activo', proximidad: 'activo', magnetico: 'activo', vision_ia: 'espera' }
    },
    {
      id: 'CAJA_IOT_02',
      deviceNum: 2,
      name: 'Caja 2 · Pasillo Lateral',
      status: 'en_espera',
      weight: 0,
      lastTag: null,
      lastActivity: null,
      presence: false,
      doorOpen: false,
      sensors: { rc522: 'espera', hx711: 'espera', proximidad: 'espera', magnetico: 'espera', vision_ia: 'espera' }
    },
    {
      id: 'CAJA_IOT_03',
      deviceNum: 3,
      name: 'Caja 3 · Express',
      status: 'en_espera',
      weight: 0,
      lastTag: null,
      lastActivity: null,
      presence: false,
      doorOpen: false,
      sensors: { rc522: 'espera', hx711: 'espera', proximidad: 'espera', magnetico: 'espera', vision_ia: 'espera' }
    }
  ]
}

function sensorStatusLabel(value) {
  if (value === 'activo') return 'Activo'
  if (value === 'espera') return 'En espera'
  if (value === 'sin_datos') return 'Sin datos'
  return 'Inactivo'
}

function describeReading(reading) {
  const type = normalizeSensorType(reading?.sensor_type)
  const value = parseFloat(reading?.numeric_value ?? 0)

  if (type === 'hx711') return `${value.toFixed(1)} g`
  if (type === 'rc522') return reading?.rfid_uid ? `Tag ${reading.rfid_uid}` : 'Lectura de tag'
  if (type === 'proximidad') return value > 0 ? 'Presencia detectada' : 'Sin presencia'
  if (type === 'magnetico') return parseMagneticState(reading).label
  if (type === 'vision_ia') return value >= 72 ? `Ocultamiento ${value.toFixed(0)}%` : 'Sin anomalías'
  return '—'
}

export default function ManagerStationsView({ realtimeOk }) {
  const [stations, setStations] = useState(buildInitialStations)
  const [readings, setReadings] = useState([])
  const [latestReadings, setLatestReadings] = useState({})
  const [loading, setLoading] = useState(true)
  const [realtimeConnected, setRealtimeConnected] = useState(false)
  const [toast, setToast] = useState(null)
  const [unlockSignals, setUnlockSignals] = useState({})
  const toastTimer = useRef(null)

  const showToast = useCallback((message, type = 'success') => {
    setToast({ message, type })
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 3600)
  }, [])

  useEffect(() => () => clearTimeout(toastTimer.current), [])

  const applyReading = useCallback((reading, stationIdOverride = null) => {
    if (!reading) return
    const type = normalizeSensorType(reading.sensor_type)
    if (!type) return

    const stationId = stationIdOverride || resolveStationIdFromReading(reading)
    const value = parseFloat(reading.numeric_value ?? 0)
    const createdAt = reading.created_at || new Date().toISOString()

    setStations((prev) =>
      prev.map((station) => {
        if (station.id !== stationId) return station

        const next = {
          ...station,
          lastActivity: createdAt,
          sensors: { ...station.sensors, [type]: 'activo' }
        }

        if (type === 'hx711') {
          next.weight = Number.isFinite(value) ? value : 0
          if (station.status !== 'alerta') {
            next.status = next.weight > 0 ? 'escaneando' : station.status === 'pagando' ? 'pagando' : 'libre'
          }
        }

        if (type === 'rc522') {
          if (reading.rfid_uid) next.lastTag = reading.rfid_uid
          if (station.status !== 'alerta' && station.status !== 'pagando') {
            next.status = 'escaneando'
          }
        }

        if (type === 'proximidad') next.presence = value > 0
        if (type === 'magnetico') next.doorOpen = parseMagneticState(reading).isOpen
        if (type === 'vision_ia' && value >= 72) next.status = 'alerta'

        return next
      })
    )
  }, [])

  const loadFeed = useCallback(async () => {
    setLoading(true)
    try {
      const data = await getSensorReadingsFromDB(40)
      const list = Array.isArray(data) ? data : []

      setReadings(list)

      const latest = {}
      list.forEach((reading) => {
        const type = normalizeSensorType(reading.sensor_type)
        if (type && !latest[type]) latest[type] = reading
      })
      setLatestReadings(latest)

      // Aplicar de más antiguo a más reciente para que gane la última lectura.
      ;[...list].reverse().forEach((reading) => applyReading(reading))
    } finally {
      setLoading(false)
    }
  }, [applyReading])

  useEffect(() => {
    loadFeed()

    const channel = supabase
      .channel('manager-stations-live-feed')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'sensor_readings' },
        (payload) => {
          const reading = payload.new
          if (!reading) return

          setReadings((prev) => [reading, ...prev.filter((item) => item.id !== reading.id)].slice(0, 40))

          const type = normalizeSensorType(reading.sensor_type)
          if (type) {
            setLatestReadings((prev) => ({ ...prev, [type]: reading }))
          }

          applyReading(reading)
        }
      )
      .subscribe((status) => {
        setRealtimeConnected(status === 'SUBSCRIBED')
      })

    return () => {
      supabase.removeChannel(channel)
    }
  }, [loadFeed, applyReading])

  // Polling de respaldo si Realtime no está disponible.
  useEffect(() => {
    if (realtimeConnected) return
    const interval = setInterval(() => loadFeed(), 30000)
    return () => clearInterval(interval)
  }, [realtimeConnected, loadFeed])

  const summary = useMemo(() => {
    return stations.reduce(
      (acc, station) => {
        if (station.status === 'alerta') acc.alerts += 1
        if (station.status === 'libre') acc.free += 1
        if (station.status === 'escaneando' || station.status === 'pagando') acc.busy += 1
        return acc
      },
      { alerts: 0, free: 0, busy: 0 }
    )
  }, [stations])

  const handleVisionSensorChange = useCallback((stationId, sensorState) => {
    setStations((prev) =>
      prev.map((station) => {
        if (station.id !== stationId) return station
        if (station.sensors.vision_ia === sensorState) return station
        return {
          ...station,
          sensors: { ...station.sensors, vision_ia: sensorState }
        }
      })
    )
  }, [])

  const handleVisionAlert = useCallback(
    (stationId, visionStatus) => {
      setStations((prev) =>
        prev.map((station) =>
          station.id === stationId
            ? {
                ...station,
                status: 'alerta',
                lastActivity: new Date().toISOString(),
                sensors: { ...station.sensors, vision_ia: 'activo' }
              }
            : station
        )
      )
      showToast(
        `⚠️ ${stationId}: Alerta Visión IA (${visionStatus?.main_action || 'posible ocultamiento'})`,
        'error'
      )
    },
    [showToast]
  )

  function updateStation(id, updater) {
    setStations((prev) => prev.map((station) => (station.id === id ? updater(station) : station)))
  }

  function handleUnlock(id) {
    updateStation(id, (station) => ({ ...station, status: 'libre', weight: 0 }))
    setUnlockSignals((prev) => ({ ...prev, [id]: (prev[id] || 0) + 1 }))
    showToast(`🔓 ${id}: caja autorizada y desbloqueada`)
  }

  function handleTare(id) {
    updateStation(id, (station) => ({
      ...station,
      weight: 0,
      status: station.status === 'alerta' ? 'alerta' : 'libre'
    }))
    showToast(`⚖️ ${id}: báscula tarada remotamente a 0 g`)
  }

  function handleRestart(id) {
    updateStation(id, (station) => ({
      ...station,
      status: 'libre',
      weight: 0,
      lastTag: null,
      presence: false,
      doorOpen: false,
      sensors:
        station.id === STATION_ID
          ? {
              rc522: 'activo',
              hx711: 'activo',
              proximidad: 'activo',
              magnetico: 'activo',
              vision_ia: station.sensors.vision_ia || 'espera'
            }
          : {
              rc522: 'espera',
              hx711: 'espera',
              proximidad: 'espera',
              magnetico: 'espera',
              vision_ia: station.sensors.vision_ia || 'espera'
            }
    }))
    showToast(`🔄 ${id}: estación reiniciada correctamente`)
  }

  function handleSimulateAlert(id) {
    updateStation(id, (station) => ({
      ...station,
      status: 'alerta',
      weight: Math.max(0, Number(station.weight) || 0) + 45
    }))
    showToast(`⚠️ ${id}: alerta anti-fraude simulada (+45 g)`, 'error')
  }

  return (
    <div className="manager-screen">
      <div className="manager-view">
      <header className="manager-header">
        <div className="manager-hero">
          <GlassIcon color="mint" size="lg" icon={ShieldCheck} label="Supervisión de cajas" />
          <div className="manager-hero-copy">
            <span className="manager-eyebrow">Gerente de Cajas · Supervisión operativa</span>
            <h1>Supervisión de Cajas en Vivo</h1>
            <p>
              Monitoreo de estaciones de autocobro, básculas HX711, tags RFID y sensores de salida.
              Sin acceso a reportes financieros ni métricas ejecutivas de ventas.
            </p>
          </div>
        </div>

        <div className="manager-header-actions">
          <div className="manager-summary-pills">
            <span className="manager-summary-pill free">
              <span className="summary-dot" />
              {summary.free} libres
            </span>
            <span className="manager-summary-pill busy">
              <span className="summary-dot" />
              {summary.busy} activas
            </span>
            <span className="manager-summary-pill alert">
              <span className="summary-dot" />
              {summary.alerts} alertas
            </span>
          </div>

          <span className={`manager-realtime ${realtimeConnected || realtimeOk ? 'on' : 'off'}`}>
            <span className="realtime-dot" />
            {realtimeConnected || realtimeOk ? <Wifi size={14} /> : <WifiOff size={14} />}
            {realtimeConnected || realtimeOk ? 'Tiempo real' : 'Polling'}
          </span>

          <button
            type="button"
            className="manager-refresh-btn"
            onClick={loadFeed}
            disabled={loading}
            title="Actualizar lecturas de sensores"
          >
            <RefreshCw size={14} className={loading ? 'spin-icon' : ''} />
            <span>{loading ? 'Actualizando...' : 'Actualizar'}</span>
          </button>
        </div>
      </header>

      {toast && (
        <div className={`manager-toast ${toast.type}`}>
          {toast.type === 'error' ? <AlertTriangle size={17} /> : <ShieldCheck size={17} />}
          <span>{toast.message}</span>
        </div>
      )}

      <section className="manager-stations-grid" aria-label="Estaciones de autocobro">
        {stations.map((station) => {
          const statusMeta = STATUS_META[station.status] || STATUS_META.libre
          const isAlert = station.status === 'alerta'
          const tone = isAlert ? 'coral' : station.status === 'libre' ? 'mint' : 'peach'
          const glassColor = tone

          return (
            <TiltGlare
              as="article"
              key={station.id}
              className={`station-card status-${statusMeta.className} tone-${tone}`}
              maxTilt={6}
            >
              <header className="station-card-header">
                <div className="station-title">
                  <GlassIcon color={glassColor} size="md" icon={Cpu} label={`Estación ${station.id}`} />
                  <div>
                    <h2>{station.id}</h2>
                    <p>{station.name}</p>
                  </div>
                </div>
                <span className={`station-status ${statusMeta.className}`}>
                  {isAlert ? <AlertTriangle size={12} /> : <Gauge size={12} />}
                  {statusMeta.label}
                </span>
              </header>

              <div className="station-metrics">
                <div className="station-metric metric-flap">
                  <span>Peso en báscula</span>
                  <SplitFlapText
                    text={`${station.weight.toFixed(1)} G`}
                    size="sm"
                    variant="mint"
                    ariaLabel={`Peso en báscula: ${station.weight.toFixed(1)} gramos`}
                  />
                </div>
                <div className="station-metric metric-flap">
                  <span>Último tag RFID</span>
                  <SplitFlapText
                    text={station.lastTag || 'SIN TAG'}
                    size="sm"
                    variant="sunny"
                    ariaLabel={`Último tag RFID: ${station.lastTag || 'sin tag'}`}
                  />
                </div>
                <div className="station-metric">
                  <span>Presencia / Puerta</span>
                  <strong>
                    {station.presence ? 'Cliente detectado' : 'Sin presencia'} ·{' '}
                    {station.doorOpen ? 'Puerta abierta' : 'Puerta cerrada'}
                  </strong>
                </div>
                <div className="station-metric">
                  <span>Última actividad</span>
                  <strong>{station.lastActivity ? getRelativeTime(station.lastActivity) : 'Sin eventos'}</strong>
                </div>
              </div>

              <div className="station-sensors">
                {Object.entries(SENSOR_META).map(([type, meta]) => {
                  const Icon = meta.Icon
                  const sensorState = station.sensors[type] || 'sin_datos'
                  return (
                    <span key={type} className={`sensor-chip ${sensorState}`} title={`${meta.name}: ${sensorStatusLabel(sensorState)}`}>
                      <span className="sensor-dot" />
                      <Icon size={13} />
                      <span>{meta.label}</span>
                      <small>{sensorStatusLabel(sensorState)}</small>
                    </span>
                  )
                })}
              </div>

              <StationVisionPanel
                station={station}
                unlockSignal={unlockSignals[station.id] || 0}
                onVisionSensorChange={handleVisionSensorChange}
                onVisionAlert={handleVisionAlert}
                onToast={showToast}
              />

              <div className="station-actions">
                <button
                  type="button"
                  className="station-action unlock"
                  onClick={() => handleUnlock(station.id)}
                  disabled={!isAlert}
                  title={isAlert ? 'Autorizar y desbloquear la caja' : 'Solo disponible durante una alerta'}
                >
                  <Unlock size={14} />
                  <span>Autorizar / Desbloquear</span>
                </button>
                <button
                  type="button"
                  className="station-action tare"
                  onClick={() => handleTare(station.id)}
                  title="Tarar la báscula HX711 remotamente"
                >
                  <Scale size={14} />
                  <span>Tarar Báscula</span>
                </button>
                <button
                  type="button"
                  className="station-action restart"
                  onClick={() => handleRestart(station.id)}
                  title="Reiniciar la estación y sus sensores"
                >
                  <Power size={14} />
                  <span>Reiniciar Estación</span>
                </button>
                <button
                  type="button"
                  className="station-action danger"
                  onClick={() => handleSimulateAlert(station.id)}
                  title="Simular una alerta de peso para la demostración"
                >
                  <LockKeyhole size={14} />
                  <span>Simular Alerta</span>
                </button>
              </div>
            </TiltGlare>
          )
        })}
      </section>

      <section className="manager-feed" aria-label="Feed técnico de sensores">
        <div className="manager-feed-header">
          <div className="manager-feed-title">
            <GlassIcon color="coral" size="md" icon={Activity} label="Feed técnico de sensores" />
            <div>
              <h2>Lecturas de Sensores · Feed Técnico</h2>
              <p>
                Últimas transmisiones de los sensores físicos de la estación.
                {latestReadings.hx711 && (
                  <> Peso actual: <strong>{parseFloat(latestReadings.hx711.numeric_value ?? 0).toFixed(1)} g</strong>.</>
                )}
              </p>
            </div>
          </div>
          <div className="manager-feed-actions">
            <span className="manager-feed-count">{readings.length} eventos</span>
            <button
              type="button"
              className="manager-refresh-btn"
              onClick={loadFeed}
              disabled={loading}
              title="Refrescar feed técnico"
            >
              <RefreshCw size={14} className={loading ? 'spin-icon' : ''} />
              <span>Refrescar</span>
            </button>
          </div>
        </div>

        <div className="manager-table-wrapper">
          <table className="manager-table">
            <thead>
              <tr>
                <th>Fecha / Hora</th>
                <th>Estación</th>
                <th>Sensor</th>
                <th>Lectura / Evento</th>
                <th>Recencia</th>
              </tr>
            </thead>
            <tbody>
              {readings.length === 0 ? (
                <tr>
                  <td colSpan={5} className="manager-table-empty">
                    No se registran lecturas de sensores todavía.
                  </td>
                </tr>
              ) : (
                readings.slice(0, 15).map((reading, index) => {
                  const type = normalizeSensorType(reading.sensor_type)
                  const meta = SENSOR_META[type]
                  return (
                    <tr key={reading.id || `${reading.created_at}-${index}`}>
                      <td>{reading.created_at ? formatExactDateTimeLaPaz(reading.created_at) : '—'}</td>
                      <td>
                        <code>{resolveStationIdFromReading(reading)}</code>
                      </td>
                      <td>
                        <span className={`feed-sensor ${type || 'unknown'}`}>
                          <span className="feed-sensor-dot" />
                          {meta ? meta.name : reading.sensor_type || 'Sensor'}
                        </span>
                      </td>
                      <td>{describeReading(reading)}</td>
                      <td>{reading.created_at ? getRelativeTime(reading.created_at) : '—'}</td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
      </div>
    </div>
  )
}
