import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Backpack,
  Camera,
  CheckCircle,
  CreditCard,
  DoorClosed,
  DoorOpen,
  Banknote,
  QrCode,
  Radio,
  RefreshCw,
  RotateCcw,
  Scale,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff
} from 'lucide-react'
import GlassIcon from '../GlassIcon'
import SplitFlapText from '../SplitFlapText'
import {
  ensureAudioUnlocked,
  playLoudCameraAlarm,
  stopLoudAlarm,
  playDoorBlockedWarning
} from '../../utils/alarmAudio'
import {
  supabase,
  recordCompletedPurchase,
  insertSensorReading,
  normalizeRfidUid,
  getLatestSensorReadingsMap,
  getSensorReadingsSince
} from '../../supabaseClient'
import {
  parseMagneticState,
  parseProximityState,
  getMagneticOpenValue,
  setMagneticOpenValue,
  formatExactDateTimeLaPaz,
  getRelativeTime
} from '../../utils/sensorAnalytics'
import { formatBs } from '../../utils/resumenAnalytics'
import './VentaRealPage.css'

const TOLERANCE_STORAGE_KEY = 'venta_real_weight_tolerance_g'
const VISION_URL_STATION_KEY = 'vision_api_url_CAJA_IOT_01'
const LEGACY_VISION_URL_KEY = 'vision_api_url'
const DEFAULT_VISION_API_URL =
  (import.meta.env.VITE_VISION_API_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '')
const VISION_ALERT_THRESHOLD = 0.72

function playTone(freq = 880, type = 'sine', duration = 0.14) {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext
    if (!AudioContext) return
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = type
    osc.frequency.setValueAtTime(freq, ctx.currentTime)
    gain.gain.setValueAtTime(0.14, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + duration)
  } catch {}
}

function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function findProductByKeyword(products, keywords, fallbackIndex = 0) {
  const activeList = products.filter((p) => p.active !== false)
  const pool = activeList.length > 0 ? activeList : products
  for (const kw of keywords) {
    const match = pool.find((p) => normalizeText(p.name).includes(kw))
    if (match) return match
  }
  return pool[fallbackIndex] || pool[0] || null
}

function matchesProductRfid(product, scannedUid) {
  if (!product || !scannedUid) return false
  const target = normalizeRfidUid(scannedUid)
  if (!target) return false
  const pRfid = normalizeRfidUid(product.rfid_uid)
  const pBarcode = normalizeRfidUid(product.barcode)
  return (pRfid && pRfid === target) || (pBarcode && pBarcode === target)
}

function findProductByRfid(products, scannedUid) {
  const target = normalizeRfidUid(scannedUid)
  if (!target) return null
  return (
    products.find((p) => {
      const pRfid = normalizeRfidUid(p.rfid_uid)
      const pBarcode = normalizeRfidUid(p.barcode)
      return (pRfid && pRfid === target) || (pBarcode && pBarcode === target)
    }) || null
  )
}

function resolveInitialVisionUrl() {
  try {
    const perStation = localStorage.getItem(VISION_URL_STATION_KEY)
    if (perStation !== null && perStation.trim()) return perStation.trim().replace(/\/+$/, '')
    const legacy = localStorage.getItem(LEGACY_VISION_URL_KEY)
    if (legacy && legacy.trim()) return legacy.trim().replace(/\/+$/, '')
  } catch {}
  return DEFAULT_VISION_API_URL
}

function resolveInitialTolerance() {
  try {
    const saved = parseFloat(localStorage.getItem(TOLERANCE_STORAGE_KEY))
    if (Number.isFinite(saved) && saved >= 1 && saved <= 500) return saved
  } catch {}
  return 10
}

export default function VentaRealPage({ products = [], onSaleCompleted, realtimeOk }) {
  // -------------------------------------------------------------
  // 1. CONFIGURACIÓN GENERAL (TOLERANCIA Y POLARIDAD PUERTA)
  // -------------------------------------------------------------
  const [scenario, setScenario] = useState(1) // 1 | 2 | 3
  const [toleranceG, setToleranceG] = useState(resolveInitialTolerance)
  const [doorOpenValue, setDoorOpenValue] = useState(getMagneticOpenValue)

  // -------------------------------------------------------------
  // 2. TELEMETRÍA EN VIVO DE SENSORES FÍSICOS (SUPABASE)
  // -------------------------------------------------------------
  const [sensorRealtimeConnected, setSensorRealtimeConnected] = useState(false)
  const [latestRfid, setLatestRfid] = useState(null)
  const [latestWeight, setLatestWeight] = useState(null)
  const [latestDoor, setLatestDoor] = useState(null)
  const [latestProximity, setLatestProximity] = useState(null)
  const [sensorErrors, setSensorErrors] = useState({ rfid: '', scale: '', door: '' })
  const [eventLog, setEventLog] = useState([])

  // -------------------------------------------------------------
  // 3. CÁMARA DE SUPERVISIÓN IA (LOCAL O TÚNEL HTTPS EN VERCEL)
  // -------------------------------------------------------------
  const [visionApiUrl, setVisionApiUrl] = useState(resolveInitialVisionUrl)
  const [visionUrlInput, setVisionUrlInput] = useState(resolveInitialVisionUrl)
  const [showVisionConfig, setShowVisionConfig] = useState(false)
  const [visionOnline, setVisionOnline] = useState(false)
  const [visionStatus, setVisionStatus] = useState(null)
  const [showCameraFeed, setShowCameraFeed] = useState(true)
  const [videoError, setVideoError] = useState(false)
  const [feedNonce, setFeedNonce] = useState(0)
  const [alarmMuted, setAlarmMuted] = useState(false)

  // -------------------------------------------------------------
  // 4. ESTADO DEL ESCENARIO 1 (VENTA DE AZÚCAR)
  // -------------------------------------------------------------
  const defaultSugar = useMemo(
    () => findProductByKeyword(products, ['azucar', 'sugar'], 0),
    [products]
  )
  const defaultNoodle = useMemo(
    () => findProductByKeyword(products, ['fideo', 'pasta', 'tallarin'], 1),
    [products]
  )

  const [s1ProductId, setS1ProductId] = useState('')
  const [s1Step, setS1Step] = useState('SELECT') // SELECT | WAIT_RFID | WAIT_WEIGHT | READY_PAYMENT | WAIT_DOOR_OPEN | WAIT_DOOR_CLOSE | COMPLETED
  const [s1ScannedUid, setS1ScannedUid] = useState(null)
  const [s1ValidatedWeight, setS1ValidatedWeight] = useState(null)
  const [s1ProximityConfirmed, setS1ProximityConfirmed] = useState(false)
  const [s1ProximityInfo, setS1ProximityInfo] = useState(null)
  const [s1PaymentMethod, setS1PaymentMethod] = useState('TARJETA')
  const [s1DoorOpenedAt, setS1DoorOpenedAt] = useState(null)
  const [s1DoorClosedAt, setS1DoorClosedAt] = useState(null)
  const [s1Warning, setS1Warning] = useState('')
  const [s1CompletedPurchase, setS1CompletedPurchase] = useState(null)
  const [s1Saving, setS1Saving] = useState(false)

  // -------------------------------------------------------------
  // 5. ESTADO DEL ESCENARIO 2 (VENTA DE AZÚCAR Y FIDEO)
  // -------------------------------------------------------------
  const [s2Prod1Id, setS2Prod1Id] = useState('')
  const [s2Prod2Id, setS2Prod2Id] = useState('')
  const [s2Step, setS2Step] = useState('SELECT') // SELECT | P1_RFID | P1_WEIGHT | P2_RFID | P2_WEIGHT | READY_PAYMENT | WAIT_DOOR_OPEN | WAIT_DOOR_CLOSE | COMPLETED
  const [s2P1Uid, setS2P1Uid] = useState(null)
  const [s2P1Weight, setS2P1Weight] = useState(null)
  const [s2P1ProximityConfirmed, setS2P1ProximityConfirmed] = useState(false)
  const [s2P2Uid, setS2P2Uid] = useState(null)
  const [s2TotalWeight, setS2TotalWeight] = useState(null)
  const [s2P2DeltaWeight, setS2P2DeltaWeight] = useState(null)
  const [s2P2ProximityConfirmed, setS2P2ProximityConfirmed] = useState(false)
  const [s2ProximityInfo, setS2ProximityInfo] = useState(null)
  const [s2PaymentMethod, setS2PaymentMethod] = useState('TARJETA')
  const [s2DoorOpenedAt, setS2DoorOpenedAt] = useState(null)
  const [s2DoorClosedAt, setS2DoorClosedAt] = useState(null)
  const [s2Warning, setS2Warning] = useState('')
  const [s2CompletedPurchase, setS2CompletedPurchase] = useState(null)
  const [s2Saving, setS2Saving] = useState(false)

  // -------------------------------------------------------------
  // 6. ESTADO DEL ESCENARIO 3 (PRODUCTO OCULTO EN MOCHILA)
  // -------------------------------------------------------------
  const [s3Step, setS3Step] = useState('IDLE') // IDLE | MONITORING | UNAUTHORIZED_ALERT
  const [s3UnpaidItems, setS3UnpaidItems] = useState([]) // [{ uid, product, scannedAt, scanCount, weightAtScan }]
  const [s3AlertInfo, setS3AlertInfo] = useState(null)
  const [s3Incidents, setS3Incidents] = useState([])

  // Refs para acceder siempre al estado más reciente desde listeners de sensores
  const seenReadingIdsRef = useRef(new Set())
  const lastPollIsoRef = useRef(new Date().toISOString())
  const prevDoorOpenRef = useRef(false)
  const prevProximityPresentRef = useRef(null)
  const prevCameraReadyRef = useRef(false)
  const lastCameraAlarmActiveRef = useRef(false)
  const s3AlertLoggedRef = useRef(false)

  useEffect(() => {
    ensureAudioUnlocked()
    return () => stopLoudAlarm()
  }, [])

  // Inicializar productos seleccionados por defecto al cargar catálogo
  useEffect(() => {
    if (!s1ProductId && defaultSugar?.id != null) {
      setS1ProductId(String(defaultSugar.id))
    }
    if (!s2Prod1Id && defaultSugar?.id != null) {
      setS2Prod1Id(String(defaultSugar.id))
    }
    if (!s2Prod2Id && defaultNoodle?.id != null) {
      setS2Prod2Id(String(defaultNoodle.id))
    }
  }, [defaultSugar, defaultNoodle, s1ProductId, s2Prod1Id, s2Prod2Id])

  const s1Product = useMemo(
    () => products.find((p) => String(p.id) === String(s1ProductId)) || defaultSugar,
    [products, s1ProductId, defaultSugar]
  )
  const s2Prod1 = useMemo(
    () => products.find((p) => String(p.id) === String(s2Prod1Id)) || defaultSugar,
    [products, s2Prod1Id, defaultSugar]
  )
  const s2Prod2 = useMemo(
    () => products.find((p) => String(p.id) === String(s2Prod2Id)) || defaultNoodle,
    [products, s2Prod2Id, defaultNoodle]
  )

  const addLog = useCallback((message, tone = 'info') => {
    setEventLog((prev) =>
      [
        {
          id: `${Date.now()}-${Math.random()}`,
          time: formatExactDateTimeLaPaz(new Date().toISOString()),
          message,
          tone
        },
        ...prev
      ].slice(0, 35)
    )
  }, [])

  // Valores derivados de sensores físicos actuales
  const liveWeightG = useMemo(() => {
    if (!latestWeight) return null
    const val = parseFloat(latestWeight.numeric_value)
    return Number.isFinite(val) ? val : null
  }, [latestWeight])

  const doorState = useMemo(
    () => parseMagneticState(latestDoor, doorOpenValue),
    [latestDoor, doorOpenValue]
  )

  const proximityState = useMemo(
    () => parseProximityState(latestProximity),
    [latestProximity]
  )

  // Cálculos de validación en tiempo real para Escenario 1
  const s1ExpectedG = Number(s1Product?.expected_weight_g || 0)
  const s1WeightDiff = liveWeightG != null ? Math.abs(liveWeightG - s1ExpectedG) : null
  const s1WeightValid =
    liveWeightG != null && s1ExpectedG > 0 && s1WeightDiff <= toleranceG

  // Cálculos de validación acumulada en tiempo real para Escenario 2
  const s2W1 = Number(s2Prod1?.expected_weight_g || 0)
  const s2W2 = Number(s2Prod2?.expected_weight_g || 0)
  const s2ExpectedTotalG = s2W1 + s2W2
  const s2P1Diff = liveWeightG != null ? Math.abs(liveWeightG - s2W1) : null
  const s2P1WeightValid = liveWeightG != null && s2W1 > 0 && s2P1Diff <= toleranceG

  const s2BaseP1 = s2P1Weight != null ? s2P1Weight : s2W1
  const s2LiveDeltaP2 = liveWeightG != null ? liveWeightG - s2BaseP1 : null
  const s2P2DeltaDiff = s2LiveDeltaP2 != null ? Math.abs(s2LiveDeltaP2 - s2W2) : null
  const s2AccumulatedDiff = liveWeightG != null ? Math.abs(liveWeightG - s2ExpectedTotalG) : null
  const s2BothWeightsValid =
    liveWeightG != null &&
    s2P1Weight != null &&
    s2W1 > 0 &&
    s2W2 > 0 &&
    s2P2DeltaDiff <= toleranceG &&
    s2AccumulatedDiff <= toleranceG

  // Telemetría de Cámara IA
  const isCameraReady =
    visionOnline && visionStatus?.ready !== false && visionStatus?.camera_connected !== false
  const visionRisk = Number(visionStatus?.fused_risk ?? 0)
  const visionAction = visionStatus?.main_action || 'Sin conexión'
  const visionFps = Number(visionStatus?.fps ?? 0)
  const visionActionNormalized = normalizeText(visionAction)
  const isVisionBagOrConcealment =
    visionOnline &&
    (visionStatus?.action_level === 'alert' ||
      visionRisk >= VISION_ALERT_THRESHOLD ||
      visionActionNormalized.includes('mochila') ||
      visionActionNormalized.includes('bolso') ||
      visionActionNormalized.includes('ocultamiento'))

  // Persistir tolerancia configurable
  function handleToleranceChange(nextVal) {
    const num = parseFloat(nextVal)
    if (!Number.isFinite(num)) return
    const clamped = Math.min(500, Math.max(1, num))
    setToleranceG(clamped)
    try {
      localStorage.setItem(TOLERANCE_STORAGE_KEY, String(clamped))
    } catch {}
  }

  // Cambiar polaridad del sensor de puerta (1 = abierta / 0 = cerrada vs invertido)
  function handleToggleDoorPolarity() {
    const next = doorOpenValue === 1 ? 0 : 1
    setMagneticOpenValue(next)
    setDoorOpenValue(next)
    addLog(
      `Lógica de sensor de puerta ajustada: ${next} = Abierta / ${next === 1 ? 0 : 1} = Cerrada`,
      'info'
    )
  }

  // Disparar alerta de venta no autorizada (Escenario 3)
  const triggerUnauthorizedAlert = useCallback(
    async ({ product, uid, reasons, evidenceUrl = null }) => {
      const alertPayload = {
        timestamp: formatExactDateTimeLaPaz(new Date().toISOString()),
        productName: product?.name || 'Producto no registrado en venta',
        uid: uid || 'Detectado por sensores',
        reasons,
        evidenceUrl,
        measuredWeightG: liveWeightG
      }

      setS3Step('UNAUTHORIZED_ALERT')
      setS3AlertInfo(alertPayload)
      setS3Incidents((prev) => [alertPayload, ...prev].slice(0, 15))
      if (!alarmMuted) {
        playLoudCameraAlarm({ pulses: 5, volume: 1.0 })
      }
      addLog(
        `🚨 VENTA NO AUTORIZADA: ${alertPayload.productName} (${reasons.join(' + ')})`,
        'error'
      )

      if (!s3AlertLoggedRef.current) {
        s3AlertLoggedRef.current = true
        await insertSensorReading({
          sensor_type: 'vision_ia',
          numeric_value: Math.max(90, Math.round(visionRisk * 100)),
          rfid_uid: uid || null,
          device_id: 1,
          metadata: {
            event: 'venta_no_autorizada',
            scenario: 3,
            product_name: alertPayload.productName,
            reasons,
            evidence_url: evidenceUrl
          }
        })
      }
    },
    [addLog, liveWeightG, visionRisk]
  )

  // Finalizar y registrar venta en Supabase (Escenarios 1 y 2) después de ciclo de puerta
  const finalizeScenario1Purchase = useCallback(
    async (closedIso) => {
      if (!s1Product || s1Saving) return
      setS1Saving(true)
      try {
        const finalWeight = s1ValidatedWeight ?? liveWeightG ?? s1ExpectedG
        const result = await recordCompletedPurchase({
          items: [
            {
              ...s1Product,
              quantity: 1,
              measured_weight_g: finalWeight
            }
          ],
          total: Number(s1Product.price || 0),
          paymentMethod: s1PaymentMethod,
          measuredWeightG: finalWeight
        })
        setS1DoorClosedAt(closedIso)
        setS1CompletedPurchase(result)
        setS1Step('COMPLETED')
        playTone(1040, 'sine', 0.18)
        setTimeout(() => playTone(1320, 'sine', 0.25), 140)
        addLog(
          `✓ Escenario 1 finalizado · Compra #${result?.id} registrada (${formatBs(s1Product.price)}, ${finalWeight.toFixed(1)} g)`,
          'ok'
        )
        onSaleCompleted?.()
      } catch (err) {
        setS1Warning(`Error registrando la compra final: ${err?.message || 'reintente'}`)
      } finally {
        setS1Saving(false)
      }
    },
    [s1Product, s1Saving, s1ValidatedWeight, liveWeightG, s1ExpectedG, s1PaymentMethod, addLog, onSaleCompleted]
  )

  const finalizeScenario2Purchase = useCallback(
    async (closedIso) => {
      if (!s2Prod1 || !s2Prod2 || s2Saving) return
      setS2Saving(true)
      try {
        const w1Real = s2P1Weight ?? s2W1
        const totalReal = s2TotalWeight ?? liveWeightG ?? s2ExpectedTotalG
        const w2Real = s2P2DeltaWeight ?? Math.max(0, totalReal - w1Real)
        const totalAmount = Number(s2Prod1.price || 0) + Number(s2Prod2.price || 0)

        const result = await recordCompletedPurchase({
          items: [
            { ...s2Prod1, quantity: 1, measured_weight_g: Number(w1Real.toFixed(1)) },
            { ...s2Prod2, quantity: 1, measured_weight_g: Number(w2Real.toFixed(1)) }
          ],
          total: totalAmount,
          paymentMethod: s2PaymentMethod,
          measuredWeightG: Number(totalReal.toFixed(1))
        })
        setS2DoorClosedAt(closedIso)
        setS2CompletedPurchase(result)
        setS2Step('COMPLETED')
        playTone(1040, 'sine', 0.18)
        setTimeout(() => playTone(1320, 'sine', 0.25), 140)
        addLog(
          `✓ Escenario 2 finalizado · Compra #${result?.id} registrada (${formatBs(totalAmount)}, total ${totalReal.toFixed(1)} g)`,
          'ok'
        )
        onSaleCompleted?.()
      } catch (err) {
        setS2Warning(`Error registrando la compra combinada: ${err?.message || 'reintente'}`)
      } finally {
        setS2Saving(false)
      }
    },
    [
      s2Prod1,
      s2Prod2,
      s2Saving,
      s2P1Weight,
      s2W1,
      s2TotalWeight,
      liveWeightG,
      s2ExpectedTotalG,
      s2P2DeltaWeight,
      s2PaymentMethod,
      addLog,
      onSaleCompleted
    ]
  )

  // -------------------------------------------------------------
  // PROCESADOR CENTRAL DE LECTURAS FÍSICAS DESDE SUPABASE
  // -------------------------------------------------------------
  const processSensorReading = useCallback(
    (reading, isInitialSnapshot = false) => {
      if (!reading) return
      const key =
        reading.id != null
          ? `id:${reading.id}`
          : `${reading.sensor_type}:${reading.created_at}:${reading.numeric_value}:${reading.rfid_uid}`
      if (!isInitialSnapshot && seenReadingIdsRef.current.has(key)) return
      seenReadingIdsRef.current.add(key)

      const type = String(reading.sensor_type || '').trim().toLowerCase()
      const nowIso = reading.created_at || new Date().toISOString()

      // --- A. LECTOR RFID RC522 ---
      if (type === 'rc522') {
        const uid = String(reading.rfid_uid || '').trim()
        setLatestRfid(reading)
        if (!uid) {
          setSensorErrors((prev) => ({
            ...prev,
            rfid: 'Lectura RFID recibida sin UID válido.'
          }))
          return
        }
        setSensorErrors((prev) => ({ ...prev, rfid: '' }))
        if (isInitialSnapshot) return

        // Escenario 1: Esperando RFID de azúcar
        if (scenario === 1 && s1Step === 'WAIT_RFID') {
          if (matchesProductRfid(s1Product, uid)) {
            setS1ScannedUid(uid)
            setS1Warning('')
            setS1Step('WAIT_WEIGHT')
            playTone(920, 'sine', 0.14)
            addLog(`📡 [Escenario 1] RFID validado para ${s1Product.name} (${uid})`, 'ok')
          } else {
            const other = findProductByRfid(products, uid)
            const msg = other
              ? `La tarjeta RFID (${uid}) corresponde a "${other.name}", no a "${s1Product?.name}". Acerque la etiqueta correcta.`
              : `Etiqueta RFID desconocida (${uid}). No coincide con "${s1Product?.name}".`
            setS1Warning(msg)
            playTone(280, 'square', 0.18)
            addLog(`⚠️ [Escenario 1] ${msg}`, 'error')
          }
        }

        // Escenario 2: RFID de producto 1 (Azúcar) o producto 2 (Fideo)
        if (scenario === 2 && s2Step === 'P1_RFID') {
          if (matchesProductRfid(s2Prod1, uid)) {
            setS2P1Uid(uid)
            setS2Warning('')
            setS2Step('P1_WEIGHT')
            playTone(920, 'sine', 0.14)
            addLog(`📡 [Escenario 2] Producto 1 identificado por RFID: ${s2Prod1.name} (${uid})`, 'ok')
          } else {
            const other = findProductByRfid(products, uid)
            const msg = other
              ? `Tarjeta leída (${uid}) pertenece a "${other.name}". Primero acerque "${s2Prod1?.name}".`
              : `Etiqueta RFID no reconocida (${uid}) para "${s2Prod1?.name}".`
            setS2Warning(msg)
            playTone(280, 'square', 0.18)
            addLog(`⚠️ [Escenario 2] ${msg}`, 'error')
          }
        } else if (scenario === 2 && s2Step === 'P2_RFID') {
          if (matchesProductRfid(s2Prod2, uid)) {
            setS2P2Uid(uid)
            setS2Warning('')
            setS2Step('P2_WEIGHT')
            playTone(960, 'sine', 0.14)
            addLog(`📡 [Escenario 2] Producto 2 identificado por RFID: ${s2Prod2.name} (${uid})`, 'ok')
          } else if (matchesProductRfid(s2Prod1, uid)) {
            const msg = `Se leyó nuevamente la etiqueta de "${s2Prod1?.name}" (${uid}). Ahora acerque la etiqueta de "${s2Prod2?.name}".`
            setS2Warning(msg)
            playTone(280, 'square', 0.18)
            addLog(`⚠️ [Escenario 2] ${msg}`, 'error')
          } else {
            const other = findProductByRfid(products, uid)
            const msg = other
              ? `Tarjeta leída (${uid}) pertenece a "${other.name}", no a "${s2Prod2?.name}".`
              : `Etiqueta RFID no reconocida (${uid}) para "${s2Prod2?.name}".`
            setS2Warning(msg)
            playTone(280, 'square', 0.18)
            addLog(`⚠️ [Escenario 2] ${msg}`, 'error')
          }
        }

        // Escenario 3: Detección RFID en proceso de compra / zona de lectura o salida
        if (scenario === 3 && s3Step === 'MONITORING') {
          const matched = findProductByRfid(products, uid)
          const normalizedUid = normalizeRfidUid(uid)
          const existing = s3UnpaidItems.find((it) => normalizeRfidUid(it.uid) === normalizedUid)

          if (!existing) {
            const newItem = {
              uid,
              product: matched,
              scannedAt: nowIso,
              scanCount: 1,
              weightAtScan: liveWeightG ?? 0
            }
            setS3UnpaidItems((prev) => [newItem, ...prev])
            playTone(760, 'sine', 0.12)
            addLog(
              `📡 [Escenario 3] Producto identificado por RFID: ${matched?.name || 'Etiqueta ' + uid} — Sin validar en balanza ni cobrar`,
              'info'
            )

            // Si al momento de la lectura la cámara ya detecta ocultamiento/mochila, alertar de inmediato
            if (isVisionBagOrConcealment) {
              triggerUnauthorizedAlert({
                product: matched,
                uid,
                reasons: [
                  `Etiqueta RFID ${uid} sin cobro`,
                  `Cámara IA detectó: ${visionAction}`
                ]
              })
            }
          } else {
            // Re-detección de la misma etiqueta sin haber sido validada en balanza ni cobrada -> paso por zona de salida / oculto en mochila
            const expectedW = Number(matched?.expected_weight_g || 0)
            const notOnScale = expectedW > 0 ? (liveWeightG ?? 0) < Math.max(5, expectedW - toleranceG) : (liveWeightG ?? 0) < 5
            const updatedScanCount = existing.scanCount + 1
            setS3UnpaidItems((prev) =>
              prev.map((it) =>
                normalizeRfidUid(it.uid) === normalizedUid
                  ? { ...it, scanCount: updatedScanCount }
                  : it
              )
            )
            if (notOnScale) {
              const reasons = [
                `Re-lectura de etiqueta RFID ${uid} en zona de lectura/salida sin cobro`,
                `Producto ausente en balanza (${(liveWeightG ?? 0).toFixed(1)} g)`
              ]
              if (isVisionBagOrConcealment) {
                reasons.push(`Cámara IA: ${visionAction}`)
              }
              triggerUnauthorizedAlert({
                product: matched,
                uid,
                reasons
              })
            }
          }
        }
      }

      // --- B. BALANZA HX711 ---
      if (type === 'hx711' || type === 'weight') {
        const val = parseFloat(reading.numeric_value)
        if (!Number.isFinite(val)) {
          setSensorErrors((prev) => ({ ...prev, scale: 'Lectura inválida de balanza HX711.' }))
          return
        }
        if (val < -5) {
          setSensorErrors((prev) => ({
            ...prev,
            scale: `Lectura negativa en balanza (${val.toFixed(1)} g). Revise calibración/tara.`
          }))
        } else {
          setSensorErrors((prev) => ({ ...prev, scale: '' }))
        }
        setLatestWeight(reading)
        if (isInitialSnapshot) return

        // Escenario 1: Validación de peso de azúcar
        if (scenario === 1 && s1Step === 'WAIT_WEIGHT' && s1Product) {
          const expected = Number(s1Product.expected_weight_g || 0)
          const diff = Math.abs(val - expected)
          if (val <= 0) {
            setS1Warning('Balanza en 0 g. Coloque el producto sobre la balanza para validar.')
          } else if (diff <= toleranceG) {
            setS1ValidatedWeight(val)
            setS1Warning('')
            playTone(880, 'triangle', 0.12)
            addLog(
              `⚖️ [Escenario 1] Peso validado: ${val.toFixed(1)} g (esperado ${expected} g ±${toleranceG} g)`,
              'ok'
            )
          } else {
            setS1ValidatedWeight(null)
            setS1Warning(
              `Peso fuera de tolerancia: detectado ${val.toFixed(1)} g vs esperado ${expected} g (diferencia ${diff.toFixed(1)} g > ±${toleranceG} g). Corrija el producto sobre la balanza.`
            )
          }
        }

        // Escenario 2 - Paso Producto 1 (Azúcar)
        if (scenario === 2 && s2Step === 'P1_WEIGHT' && s2Prod1) {
          const expected1 = Number(s2Prod1.expected_weight_g || 0)
          const diff1 = Math.abs(val - expected1)
          if (val <= 0) {
            setS2Warning(`Balanza en 0 g. Coloque "${s2Prod1.name}" sobre la balanza.`)
          } else if (diff1 <= toleranceG) {
            setS2P1Weight(val)
            setS2Warning('')
            playTone(880, 'triangle', 0.14)
            if (s2P1ProximityConfirmed || proximityState.isPresent) {
              if (!s2P1ProximityConfirmed) {
                setS2P1ProximityConfirmed(true)
                setS2ProximityInfo({ label: proximityState.label, time: nowIso })
              }
              setS2Step('P2_RFID')
              addLog(
                `⚖️ [Escenario 2] ${s2Prod1.name} validado (${val.toFixed(1)} g + cercanía confirmada). Ahora acerque RFID de ${s2Prod2?.name}.`,
                'ok'
              )
            } else {
              addLog(
                `⚖️ [Escenario 2] Peso de ${s2Prod1.name} validado (${val.toFixed(1)} g). Esperando señal de cercanía al colocar el objeto...`,
                'info'
              )
            }
          } else {
            setS2P1Weight(null)
            setS2Warning(
              `Peso de "${s2Prod1.name}" fuera de tolerancia: ${val.toFixed(1)} g vs ${expected1} g (dif. ${diff1.toFixed(1)} g). Corrija antes de continuar.`
            )
          }
        }

        // Escenario 2 - Paso Producto 2 (Fideo acumulado con Azúcar)
        if (scenario === 2 && s2Step === 'P2_WEIGHT' && s2Prod1 && s2Prod2) {
          const w1 = Number(s2Prod1.expected_weight_g || 0)
          const w2 = Number(s2Prod2.expected_weight_g || 0)
          const baseP1 = s2P1Weight ?? w1
          const expectedTotal = w1 + w2
          const deltaP2 = val - baseP1
          const diffDeltaP2 = Math.abs(deltaP2 - w2)
          const diffTotal = Math.abs(val - expectedTotal)

          if (val <= 0) {
            setS2Warning(`Balanza vacía. Ambos productos (${s2Prod1.name} y ${s2Prod2.name}) deben estar sobre la balanza.`)
          } else if (Math.abs(val - w2) <= toleranceG && diffTotal > toleranceG) {
            setS2TotalWeight(null)
            setS2P2DeltaWeight(null)
            setS2Warning(
              `Se detectó solo el peso de "${s2Prod2.name}" (${val.toFixed(1)} g). Mantenga "${s2Prod1.name}" y "${s2Prod2.name}" juntos en la balanza para alcanzar ${expectedTotal.toFixed(1)} g.`
            )
          } else if (diffDeltaP2 <= toleranceG && diffTotal <= toleranceG) {
            setS2TotalWeight(val)
            setS2P2DeltaWeight(deltaP2)
            setS2Warning('')
            playTone(960, 'triangle', 0.14)
            addLog(
              `⚖️ [Escenario 2] Peso acumulado validado: ${val.toFixed(1)} g (Azúcar ${baseP1.toFixed(1)} g + Fideo ${deltaP2.toFixed(1)} g ≈ ${expectedTotal.toFixed(1)} g)`,
              'ok'
            )
          } else {
            setS2TotalWeight(null)
            setS2P2DeltaWeight(null)
            setS2Warning(
              `Peso acumulado fuera de tolerancia: total detectado ${val.toFixed(1)} g vs esperado ${expectedTotal.toFixed(1)} g (incremento Fideo: ${deltaP2.toFixed(1)} g vs ${w2} g).`
            )
          }
        }

        // Escenario 3: Producto retirado de la balanza sin haber pagado
        if (scenario === 3 && s3Step === 'MONITORING' && s3UnpaidItems.length > 0) {
          const latestUnpaid = s3UnpaidItems[0]
          if (latestUnpaid.weightAtScan > 20 && val < 5) {
            triggerUnauthorizedAlert({
              product: latestUnpaid.product,
              uid: latestUnpaid.uid,
              reasons: [
                `Producto ${latestUnpaid.product?.name || latestUnpaid.uid} retirado de la balanza sin pago`,
                `Peso cayó a ${val.toFixed(1)} g`
              ]
            })
          }
        }
      }

      // --- C. SENSOR MAGNÉTICO DE PUERTA ---
      if (type === 'magnetico') {
        const parsedDoor = parseMagneticState(reading, doorOpenValue)
        const wasOpen = prevDoorOpenRef.current
        prevDoorOpenRef.current = parsedDoor.isOpen
        setLatestDoor(reading)
        setSensorErrors((prev) => ({ ...prev, door: '' }))

        if (isInitialSnapshot) return

        // Escenario 1: Verificación de ciclo Apertura -> Cierre tras cobro
        if (scenario === 1) {
          if (s1Step === 'WAIT_DOOR_OPEN' && parsedDoor.isOpen) {
            setS1DoorOpenedAt(nowIso)
            setS1Warning('')
            setS1Step('WAIT_DOOR_CLOSE')
            playTone(740, 'sine', 0.14)
            addLog(`🚪 [Escenario 1] Puerta abierta (valor ${parsedDoor.rawValue}). Esperando cierre...`, 'info')
          } else if (s1Step === 'WAIT_DOOR_CLOSE' && !parsedDoor.isOpen) {
            addLog(`🚪 [Escenario 1] Puerta cerrada correctamente (valor ${parsedDoor.rawValue}).`, 'ok')
            finalizeScenario1Purchase(nowIso)
          } else if (
            ['WAIT_RFID', 'WAIT_WEIGHT', 'READY_PAYMENT'].includes(s1Step) &&
            parsedDoor.isOpen &&
            !wasOpen
          ) {
            setS1Warning('⚠️ Puerta abierta antes de completar el pago. Ciérrela y finalice el cobro.')
            addLog('⚠️ [Escenario 1] Puerta abierta antes del cobro.', 'error')
          }
        }

        // Escenario 2: Verificación de ciclo Apertura -> Cierre tras cobro
        if (scenario === 2) {
          if (s2Step === 'WAIT_DOOR_OPEN' && parsedDoor.isOpen) {
            setS2DoorOpenedAt(nowIso)
            setS2Warning('')
            setS2Step('WAIT_DOOR_CLOSE')
            playTone(740, 'sine', 0.14)
            addLog(`🚪 [Escenario 2] Puerta abierta (valor ${parsedDoor.rawValue}). Esperando cierre...`, 'info')
          } else if (s2Step === 'WAIT_DOOR_CLOSE' && !parsedDoor.isOpen) {
            addLog(`🚪 [Escenario 2] Puerta cerrada correctamente (valor ${parsedDoor.rawValue}).`, 'ok')
            finalizeScenario2Purchase(nowIso)
          } else if (
            ['P1_RFID', 'P1_WEIGHT', 'P2_RFID', 'P2_WEIGHT', 'READY_PAYMENT'].includes(s2Step) &&
            parsedDoor.isOpen &&
            !wasOpen
          ) {
            setS2Warning('⚠️ Puerta abierta antes de completar el cobro de ambos productos.')
            addLog('⚠️ [Escenario 2] Puerta abierta antes del cobro.', 'error')
          }
        }

        // Escenario 3: Puerta abierta mientras hay un producto RFID sin cobrar o alerta visual
        if (scenario === 3 && s3Step === 'MONITORING' && parsedDoor.isOpen) {
          if (s3UnpaidItems.length > 0 || isVisionBagOrConcealment) {
            const item = s3UnpaidItems[0]
            const reasons = ['Puerta de salida abierta sin compra validada ni cobrada']
            if (item) {
              reasons.unshift(`Producto RFID ${item.product?.name || item.uid} (${item.uid}) sin cobro`)
            }
            if (isVisionBagOrConcealment) {
              reasons.push(`Cámara IA: ${visionAction}`)
            }
            triggerUnauthorizedAlert({
              product: item?.product || null,
              uid: item?.uid || null,
              reasons
            })
          }
        }
      }

      // --- D. SENSOR DE PROXIMIDAD (HC-SR04 / IR) ---
      if (type === 'proximidad') {
        const pState = parseProximityState(reading)
        const wasPresent = prevProximityPresentRef.current
        prevProximityPresentRef.current = pState.isPresent
        setLatestProximity(reading)
        if (isInitialSnapshot) return

        // Escenario 1: Confirmar cercanía al colocar el objeto (durante RFID o pesaje)
        if (
          scenario === 1 &&
          (s1Step === 'WAIT_RFID' || s1Step === 'WAIT_WEIGHT') &&
          pState.isPresent &&
          !s1ProximityConfirmed
        ) {
          setS1ProximityConfirmed(true)
          setS1ProximityInfo({ label: pState.label, time: nowIso })
          playTone(680, 'sine', 0.1)
          addLog(
            `📏 [Escenario 1] Cercanía presenciada al colocar el objeto (${pState.label})`,
            'ok'
          )
        }

        // Escenario 2: Confirmar cercanía al colocar Azúcar (P1) y Fideo (P2)
        if (
          scenario === 2 &&
          (s2Step === 'P1_RFID' || s2Step === 'P1_WEIGHT') &&
          pState.isPresent &&
          !s2P1ProximityConfirmed
        ) {
          setS2P1ProximityConfirmed(true)
          setS2ProximityInfo({ label: pState.label, time: nowIso })
          playTone(680, 'sine', 0.1)
          addLog(
            `📏 [Escenario 2] Cercanía presenciada al colocar ${s2Prod1?.name || 'Azúcar'} (${pState.label})`,
            'ok'
          )
          // Si el peso del producto 1 ya había sido validado, avanzar automáticamente a P2_RFID
          if (s2Step === 'P1_WEIGHT' && s2P1Weight != null) {
            setS2Step('P2_RFID')
            addLog(
              `✓ [Escenario 2] ${s2Prod1?.name} completo (peso + cercanía). Ahora acerque RFID de ${s2Prod2?.name}.`,
              'ok'
            )
          }
        } else if (
          scenario === 2 &&
          (s2Step === 'P2_RFID' || s2Step === 'P2_WEIGHT') &&
          pState.isPresent &&
          !s2P2ProximityConfirmed
        ) {
          setS2P2ProximityConfirmed(true)
          setS2ProximityInfo({ label: pState.label, time: nowIso })
          playTone(720, 'sine', 0.1)
          addLog(
            `📏 [Escenario 2] Cercanía presenciada al colocar ${s2Prod2?.name || 'Fideo'} (${pState.label})`,
            'ok'
          )
        }

        // Escenario 3: Retiro / salida de la zona de venta con producto RFID sin validar ni cobrar
        if (scenario === 3 && s3Step === 'MONITORING' && s3UnpaidItems.length > 0) {
          const leftZone = (wasPresent === true && !pState.isPresent) || (!pState.isPresent && s3UnpaidItems.length > 0)
          const item = s3UnpaidItems[0]
          const expectedW = Number(item.product?.expected_weight_g || 0)
          const notValidatedOnScale =
            expectedW > 0 ? (liveWeightG ?? 0) < Math.max(5, expectedW - toleranceG) : true

          if (leftZone && notValidatedOnScale) {
            const reasons = [
              `Retiro de zona de venta detectado por proximidad (${pState.label})`,
              `Producto RFID ${item.product?.name || item.uid} (${item.uid}) sin validar ni cobrar`
            ]
            if (isVisionBagOrConcealment) {
              reasons.push(`Cámara IA: ${visionAction}`)
            }
            triggerUnauthorizedAlert({
              product: item.product,
              uid: item.uid,
              reasons
            })
          }
        }
      }
    },
    [
      scenario,
      s1Step,
      s1Product,
      s1ProximityConfirmed,
      s2Step,
      s2Prod1,
      s2Prod2,
      s2P1Weight,
      s2P1ProximityConfirmed,
      s2P2ProximityConfirmed,
      s3Step,
      s3UnpaidItems,
      products,
      toleranceG,
      doorOpenValue,
      liveWeightG,
      proximityState,
      isVisionBagOrConcealment,
      visionAction,
      alarmMuted,
      addLog,
      finalizeScenario1Purchase,
      finalizeScenario2Purchase,
      triggerUnauthorizedAlert
    ]
  )

  // Mantener una ref actualizada del procesador para evitar re-suscripciones constantes
  const processReadingRef = useRef(processSensorReading)
  useEffect(() => {
    processReadingRef.current = processSensorReading
  }, [processSensorReading])

  // -------------------------------------------------------------
  // SUSCRIPCIÓN SUPABASE REALTIME + POLLING DE RESPALDO (VERCEL)
  // -------------------------------------------------------------
  useEffect(() => {
    let cancelled = false

    ;(async () => {
      const latestMap = await getLatestSensorReadingsMap(['rc522', 'hx711', 'magnetico', 'proximidad'])
      if (cancelled) return
      Object.values(latestMap).forEach((row) => {
        if (row.created_at && row.created_at > lastPollIsoRef.current) {
          lastPollIsoRef.current = row.created_at
        }
        processReadingRef.current(row, true)
      })
    })()

    const channel = supabase
      .channel('venta-real-live-sensors')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'sensor_readings' },
        (payload) => {
          if (cancelled || !payload?.new) return
          if (payload.new.created_at && payload.new.created_at > lastPollIsoRef.current) {
            lastPollIsoRef.current = payload.new.created_at
          }
          processReadingRef.current(payload.new, false)
        }
      )
      .subscribe((status) => {
        setSensorRealtimeConnected(status === 'SUBSCRIBED')
      })

    const pollTimer = setInterval(async () => {
      if (cancelled) return
      const rows = await getSensorReadingsSince(lastPollIsoRef.current, 25)
      if (cancelled || rows.length === 0) return
      rows.forEach((row) => {
        if (row.created_at && row.created_at > lastPollIsoRef.current) {
          lastPollIsoRef.current = row.created_at
        }
        processReadingRef.current(row, false)
      })
    }, 1200)

    return () => {
      cancelled = true
      clearInterval(pollTimer)
      supabase.removeChannel(channel)
    }
  }, [])

  // -------------------------------------------------------------
  // POLLING DE CÁMARA VISIÓN IA + INTEGRACIÓN CON ESCENARIO 3
  // -------------------------------------------------------------
  useEffect(() => {
    if (!visionApiUrl) {
      setVisionOnline(false)
      setVisionStatus(null)
      return undefined
    }
    let cancelled = false
    let timer = null

    async function pollVision() {
      try {
        const res = await fetch(`${visionApiUrl}/api/status`, { cache: 'no-store' })
        if (!res.ok) throw new Error('vision-offline')
        const data = await res.json()
        if (cancelled) return
        setVisionStatus(data)
        setVisionOnline(true)
      } catch {
        if (cancelled) return
        setVisionOnline(false)
        setVisionStatus(null)
      } finally {
        if (!cancelled) timer = setTimeout(pollVision, 500)
      }
    }

    pollVision()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [visionApiUrl])

  useEffect(() => {
    if (isCameraReady && !prevCameraReadyRef.current) {
      setVideoError(false)
      setFeedNonce((n) => n + 1)
    }
    prevCameraReadyRef.current = isCameraReady
  }, [isCameraReady])

  useEffect(() => {
    if (!showCameraFeed || !videoError || !isCameraReady) return undefined
    const t = setTimeout(() => {
      setVideoError(false)
      setFeedNonce((n) => n + 1)
    }, 1500)
    return () => clearTimeout(t)
  }, [showCameraFeed, videoError, isCameraReady])

  // Alarma sonora fuerte automática cuando la cámara IA detecta ocultamiento o alerta en cualquier escenario
  useEffect(() => {
    const isHardVisionAlert =
      visionOnline &&
      (visionStatus?.action_level === 'alert' ||
        visionRisk >= VISION_ALERT_THRESHOLD ||
        isVisionBagOrConcealment)

    if (!isHardVisionAlert) {
      lastCameraAlarmActiveRef.current = false
      return
    }

    if (lastCameraAlarmActiveRef.current) return
    lastCameraAlarmActiveRef.current = true

    if (!alarmMuted) {
      playLoudCameraAlarm({ pulses: 4, volume: 0.95 })
    }
    addLog(
      `🔊 Alarma fuerte activada por Cámara IA (${visionAction} · Riesgo ${Math.round(visionRisk * 100)}%)`,
      'error'
    )
  }, [visionOnline, visionStatus?.action_level, visionRisk, isVisionBagOrConcealment, visionAction, alarmMuted, addLog])

  // Si la proximidad ya está activa al entrar en fase de colocación, confirmar cercanía automáticamente
  useEffect(() => {
    if (scenario === 1 && s1Step === 'WAIT_WEIGHT' && !s1ProximityConfirmed && proximityState.isPresent) {
      setS1ProximityConfirmed(true)
      setS1ProximityInfo({ label: proximityState.label, time: latestProximity?.created_at || new Date().toISOString() })
      addLog(`📏 [Escenario 1] Cercanía confirmada al colocar objeto (${proximityState.label})`, 'ok')
    }
  }, [scenario, s1Step, s1ProximityConfirmed, proximityState, latestProximity, addLog])

  useEffect(() => {
    if (scenario === 2 && s2Step === 'P1_WEIGHT' && !s2P1ProximityConfirmed && proximityState.isPresent) {
      setS2P1ProximityConfirmed(true)
      setS2ProximityInfo({ label: proximityState.label, time: latestProximity?.created_at || new Date().toISOString() })
      addLog(`📏 [Escenario 2] Cercanía confirmada al colocar ${s2Prod1?.name || 'Azúcar'} (${proximityState.label})`, 'ok')
    }
    if (scenario === 2 && s2Step === 'P2_WEIGHT' && !s2P2ProximityConfirmed && proximityState.isPresent) {
      setS2P2ProximityConfirmed(true)
      setS2ProximityInfo({ label: proximityState.label, time: latestProximity?.created_at || new Date().toISOString() })
      addLog(`📏 [Escenario 2] Cercanía confirmada al colocar ${s2Prod2?.name || 'Fideo'} (${proximityState.label})`, 'ok')
    }
  }, [scenario, s2Step, s2P1ProximityConfirmed, s2P2ProximityConfirmed, proximityState, latestProximity, s2Prod1, s2Prod2, addLog])

  // En Escenario 3, si la cámara detecta ocultamiento/mochila mientras hay un producto RFID sin cobrar (o alerta directa >= umbral)
  useEffect(() => {
    if (scenario !== 3 || s3Step !== 'MONITORING') return
    if (!isVisionBagOrConcealment) return

    const hasUnpaidRfid = s3UnpaidItems.length > 0
    const isHardAlert =
      visionStatus?.action_level === 'alert' || visionRisk >= VISION_ALERT_THRESHOLD

    if (!hasUnpaidRfid && !isHardAlert) return

    let cancelled = false
    ;(async () => {
      let evidenceUrl = null
      try {
        const res = await fetch(`${visionApiUrl}/api/alerts`, { cache: 'no-store' })
        if (res.ok) {
          const data = await res.json()
          const first = Array.isArray(data?.alerts) ? data.alerts[0] : null
          if (first?.evidence_url) evidenceUrl = `${visionApiUrl}${first.evidence_url}`
        }
      } catch {}

      if (cancelled) return
      const item = s3UnpaidItems[0]
      const reasons = [`Cámara IA detectó ocultamiento en mochila/bolso: "${visionAction}"`]
      if (item) {
        reasons.unshift(
          `Producto identificado por RFID (${item.product?.name || item.uid}) sin validar ni cobrar`
        )
      } else {
        reasons.push('Artículo ocultado sin registro en la compra')
      }

      triggerUnauthorizedAlert({
        product: item?.product || null,
        uid: item?.uid || null,
        reasons,
        evidenceUrl
      })
    })()

    return () => {
      cancelled = true
    }
  }, [
    scenario,
    s3Step,
    isVisionBagOrConcealment,
    visionStatus?.action_level,
    visionRisk,
    visionAction,
    visionApiUrl,
    s3UnpaidItems,
    triggerUnauthorizedAlert
  ])

  // -------------------------------------------------------------
  // ACCIONES DE CONTROL DE ESCENARIOS
  // -------------------------------------------------------------
  function resetScenario1() {
    setS1Step('SELECT')
    setS1ScannedUid(null)
    setS1ValidatedWeight(null)
    setS1ProximityConfirmed(false)
    setS1ProximityInfo(null)
    setS1DoorOpenedAt(null)
    setS1DoorClosedAt(null)
    setS1Warning('')
    setS1CompletedPurchase(null)
  }

  function startScenario1() {
    if (!s1Product) {
      setS1Warning('Seleccione un producto válido del catálogo antes de iniciar.')
      return
    }
    setS1ScannedUid(null)
    setS1ValidatedWeight(null)
    setS1ProximityConfirmed(false)
    setS1ProximityInfo(null)
    setS1DoorOpenedAt(null)
    setS1DoorClosedAt(null)
    setS1Warning('')
    setS1CompletedPurchase(null)
    setS1Step('WAIT_RFID')
    addLog(`▶️ [Escenario 1] Venta iniciada para ${s1Product.name}. Esperando lectura RFID RC522...`, 'info')
  }

  function proceedScenario1ToPayment() {
    if (!s1WeightValid) {
      setS1Warning('No se puede avanzar al cobro mientras el peso no coincida dentro de la tolerancia.')
      return
    }
    if (!s1ProximityConfirmed) {
      setS1Warning('Aún no se ha presenciado cercanía en el sensor de proximidad al colocar el objeto. Acerque la mano/producto frente al sensor.')
      return
    }
    if (doorState.isOpen) {
      playDoorBlockedWarning()
      setS1Warning('La puerta está abierta. Debe cerrar la puerta antes de avanzar al pago.')
      return
    }
    setS1ValidatedWeight(liveWeightG)
    setS1Warning('')
    setS1Step('READY_PAYMENT')
    addLog(`💳 [Escenario 1] Peso (${liveWeightG?.toFixed(1)} g) y cercanía confirmados. Listo para cobro.`, 'ok')
  }

  function confirmScenario1Payment() {
    if (!s1ValidatedWeight || !s1ScannedUid || !s1ProximityConfirmed) {
      setS1Warning('Faltan validaciones obligatorias (RFID, cercanía y peso) antes de confirmar el pago.')
      return
    }
    if (doorState.isOpen) {
      playDoorBlockedWarning()
      setS1Warning('🚫 Pago bloqueado: la puerta está ABIERTA. Cierre la puerta de la estación para poder pagar.')
      addLog('🚫 [Escenario 1] Intento de pago bloqueado porque la puerta está abierta.', 'error')
      return
    }
    setS1Warning('')
    playTone(1000, 'sine', 0.16)
    setS1Step('WAIT_DOOR_OPEN')
    addLog(
      `💳 [Escenario 1] Pago confirmado (${s1PaymentMethod}). Puerta cerrada verificada: ahora abra y cierre la puerta para retirar.`,
      'ok'
    )
  }

  function resetScenario2() {
    setS2Step('SELECT')
    setS2P1Uid(null)
    setS2P1Weight(null)
    setS2P1ProximityConfirmed(false)
    setS2P2Uid(null)
    setS2TotalWeight(null)
    setS2P2DeltaWeight(null)
    setS2P2ProximityConfirmed(false)
    setS2ProximityInfo(null)
    setS2DoorOpenedAt(null)
    setS2DoorClosedAt(null)
    setS2Warning('')
    setS2CompletedPurchase(null)
  }

  function startScenario2() {
    if (!s2Prod1 || !s2Prod2) {
      setS2Warning('Seleccione ambos productos (Azúcar y Fideo) antes de iniciar.')
      return
    }
    if (String(s2Prod1.id) === String(s2Prod2.id)) {
      setS2Warning('Seleccione dos productos distintos (Producto 1: Azúcar y Producto 2: Fideo).')
      return
    }
    setS2P1Uid(null)
    setS2P1Weight(null)
    setS2P1ProximityConfirmed(false)
    setS2P2Uid(null)
    setS2TotalWeight(null)
    setS2P2DeltaWeight(null)
    setS2P2ProximityConfirmed(false)
    setS2ProximityInfo(null)
    setS2DoorOpenedAt(null)
    setS2DoorClosedAt(null)
    setS2Warning('')
    setS2CompletedPurchase(null)
    setS2Step('P1_RFID')
    addLog(
      `▶️ [Escenario 2] Venta combinada iniciada (${s2Prod1.name} + ${s2Prod2.name}). Esperando RFID de ${s2Prod1.name}...`,
      'info'
    )
  }

  function proceedScenario2ToPayment() {
    if (!s2BothWeightsValid) {
      setS2Warning(
        `No se puede cobrar: verifique que ambos productos estén sobre la balanza (esperado acumulado ${s2ExpectedTotalG.toFixed(1)} g ±${toleranceG} g).`
      )
      return
    }
    if (!s2P1ProximityConfirmed || !s2P2ProximityConfirmed) {
      setS2Warning(
        'Falta confirmar la cercanía del sensor de proximidad al colocar el producto sobre la balanza.'
      )
      return
    }
    if (doorState.isOpen) {
      playDoorBlockedWarning()
      setS2Warning('La puerta está abierta. Ciérrela antes de pasar al cobro.')
      return
    }
    setS2TotalWeight(liveWeightG)
    setS2P2DeltaWeight(s2LiveDeltaP2)
    setS2Warning('')
    setS2Step('READY_PAYMENT')
    addLog(
      `💳 [Escenario 2] Ambos productos, peso acumulado (${liveWeightG?.toFixed(1)} g) y cercanía validados. Listo para cobro.`,
      'ok'
    )
  }

  function confirmScenario2Payment() {
    if (!s2P1Uid || !s2P2Uid || !s2P1Weight || !s2TotalWeight || !s2P1ProximityConfirmed || !s2P2ProximityConfirmed) {
      setS2Warning('No se puede completar el cobro sin la validación RFID, cercanía y peso de ambos productos.')
      return
    }
    if (doorState.isOpen) {
      playDoorBlockedWarning()
      setS2Warning('🚫 Pago bloqueado: la puerta está ABIERTA. Cierre la puerta de la estación para poder pagar.')
      addLog('🚫 [Escenario 2] Intento de pago bloqueado porque la puerta está abierta.', 'error')
      return
    }
    setS2Warning('')
    playTone(1000, 'sine', 0.16)
    setS2Step('WAIT_DOOR_OPEN')
    addLog(
      `💳 [Escenario 2] Pago total confirmado (${s2PaymentMethod}). Puerta cerrada verificada: ahora abra y cierre la puerta para retirar.`,
      'ok'
    )
  }

  function startScenario3() {
    setS3UnpaidItems([])
    setS3AlertInfo(null)
    s3AlertLoggedRef.current = false
    setS3Step('MONITORING')
    addLog(
      '🛡️ [Escenario 3] Supervisión anti-robo iniciada (RFID RC522 + Balanza + Puerta + Proximidad + Cámara IA).',
      'info'
    )
  }

  function resetScenario3() {
    setS3Step('IDLE')
    setS3UnpaidItems([])
    setS3AlertInfo(null)
    s3AlertLoggedRef.current = false
  }

  function handleSaveVisionUrl(e) {
    e.preventDefault()
    const cleaned = visionUrlInput.trim().replace(/\/+$/, '')
    setVisionApiUrl(cleaned)
    setVisionUrlInput(cleaned)
    setShowVisionConfig(false)
    setVideoError(false)
    setFeedNonce((n) => n + 1)
    try {
      localStorage.setItem(VISION_URL_STATION_KEY, cleaned)
    } catch {}
  }

  const isRealtimeActive = sensorRealtimeConnected || realtimeOk

  return (
    <div className="venta-real-page">
      {/* =========================================================
          1. ENCABEZADO Y CONTROLES DE TOLERANCIA / SENSOR PUERTA
         ========================================================= */}
      <header className="vr-header-bar">
        <div className="vr-header-title">
          <GlassIcon icon={ShoppingBag} color="coral" size={46} label="Venta Real" />
          <div>
            <h1>Venta Real · Sensores Físicos IoT</h1>
            <p>
              Ejecución en vivo sobre Vercel + Supabase con lector RFID RC522, balanza HX711,
              sensor magnético de puerta y cámara de visión artificial del local.
            </p>
          </div>
        </div>

        <div className="vr-header-controls">
          <div className="vr-config-pill" title="Margen de tolerancia configurable para la balanza HX711">
            <Scale size={14} color="var(--coral-dark)" />
            <span>Tolerancia ±</span>
            <input
              type="number"
              min={1}
              max={500}
              step={1}
              value={toleranceG}
              onChange={(e) => handleToleranceChange(e.target.value)}
            />
            <span>g</span>
          </div>

          <button
            type="button"
            className="vr-polarity-btn"
            onClick={handleToggleDoorPolarity}
            title="Verifica y ajusta qué valor del sensor físico indica puerta abierta"
          >
            {doorState.isOpen ? <DoorOpen size={14} /> : <DoorClosed size={14} />}
            <span>
              Puerta: {doorOpenValue} = Abierta / {doorOpenValue === 1 ? 0 : 1} = Cerrada
            </span>
          </button>

          <span className={`vr-live-badge ${isRealtimeActive ? 'on' : 'wait'}`} style={{ padding: '7px 11px', fontSize: 11 }}>
            {isRealtimeActive ? <Wifi size={13} /> : <WifiOff size={13} />}
            {isRealtimeActive ? 'Supabase Realtime' : 'Polling 1.2s'}
          </span>
        </div>
      </header>

      {/* =========================================================
          2. MONITOR EN VIVO DE SENSORES FÍSICOS (DESDE SUPABASE)
         ========================================================= */}
      <section className="vr-sensors-strip" aria-label="Estado en vivo de sensores físicos">
        {/* RFID RC522 */}
        <div className={`vr-sensor-tile ${sensorErrors.rfid ? 'tone-alert' : latestRfid ? 'tone-ok' : ''}`}>
          <div className="vr-sensor-tile-head">
            <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <Radio size={14} color="var(--coral-dark)" /> Lector RFID RC522
            </span>
            <span className={`vr-live-badge ${latestRfid ? 'on' : 'wait'}`}>
              {latestRfid ? 'Activo' : 'En espera'}
            </span>
          </div>
          <div className="vr-sensor-tile-value" style={{ fontFamily: 'monospace' }}>
            {latestRfid?.rfid_uid || 'Sin lectura'}
          </div>
          <div className="vr-sensor-tile-sub">
            <span>
              {latestRfid?.rfid_uid
                ? findProductByRfid(products, latestRfid.rfid_uid)?.name || 'Tag sin producto'
                : 'Acerque tarjeta al lector'}
            </span>
            <span>{latestRfid?.created_at ? getRelativeTime(latestRfid.created_at) : '—'}</span>
          </div>
        </div>

        {/* Balanza HX711 */}
        <div className={`vr-sensor-tile ${sensorErrors.scale ? 'tone-alert' : liveWeightG != null ? 'tone-ok' : ''}`}>
          <div className="vr-sensor-tile-head">
            <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <Scale size={14} color="#925d10" /> Balanza HX711
            </span>
            <span className={`vr-live-badge ${sensorErrors.scale ? 'warn' : liveWeightG != null ? 'on' : 'wait'}`}>
              {sensorErrors.scale ? 'Error' : liveWeightG != null ? 'En vivo' : 'Sin señal'}
            </span>
          </div>
          <div>
            <SplitFlapText
              text={liveWeightG != null ? `${liveWeightG.toFixed(1)} G` : '--- G'}
              size="sm"
              variant="mint"
              ariaLabel="Peso actual en balanza"
            />
          </div>
          <div className="vr-sensor-tile-sub">
            <span>{sensorErrors.scale || `Margen configurado: ±${toleranceG} g`}</span>
            <span>{latestWeight?.created_at ? getRelativeTime(latestWeight.created_at) : '—'}</span>
          </div>
        </div>

        {/* Sensor Magnético Puerta */}
        <div className={`vr-sensor-tile ${doorState.isOpen ? 'tone-alert' : latestDoor ? 'tone-ok' : ''}`}>
          <div className="vr-sensor-tile-head">
            <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              {doorState.isOpen ? <DoorOpen size={14} color="var(--coral-dark)" /> : <DoorClosed size={14} color="var(--mint-dark)" />}
              Sensor Puerta
            </span>
            <span className={`vr-live-badge ${doorState.isOpen ? 'warn' : 'on'}`}>
              {doorState.label}
            </span>
          </div>
          <div className="vr-sensor-tile-value">
            {doorState.isOpen ? 'ABIERTA' : 'CERRADA'}
          </div>
          <div className="vr-sensor-tile-sub">
            <span>
              Señal física: <code>{doorState.rawValue != null ? doorState.rawValue : '—'}</code>
            </span>
            <span>{latestDoor?.created_at ? getRelativeTime(latestDoor.created_at) : '—'}</span>
          </div>
        </div>

        {/* Proximidad + Cámara */}
        <div className={`vr-sensor-tile ${isVisionBagOrConcealment ? 'tone-alert' : isCameraReady ? 'tone-ok' : ''}`}>
          <div className="vr-sensor-tile-head">
            <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <Activity size={14} color="var(--mint-dark)" /> Proximidad / Cámara
            </span>
            <span className={`vr-live-badge ${isVisionBagOrConcealment ? 'warn' : isCameraReady ? 'on' : 'wait'}`}>
              {isCameraReady ? `IA ${visionFps.toFixed(0)} FPS` : 'Cámara espera'}
            </span>
          </div>
          <div className="vr-sensor-tile-value">
            {proximityState.label}
          </div>
          <div className="vr-sensor-tile-sub">
            <span>IA: {visionAction}</span>
            <span>{latestProximity?.created_at ? getRelativeTime(latestProximity.created_at) : '—'}</span>
          </div>
        </div>
      </section>

      {/* =========================================================
          3. SELECTOR DE LOS 3 ESCENARIOS DE VENTA REAL
         ========================================================= */}
      <section className="vr-scenarios-tabs" aria-label="Escenarios de venta real">
        <button
          type="button"
          className={`vr-scenario-tab ${scenario === 1 ? 'active' : ''}`}
          onClick={() => setScenario(1)}
        >
          <GlassIcon icon={ShoppingBag} color="mint" size="sm" />
          <div className="vr-scenario-tab-copy">
            <h3>Escenario 1 · Venta de Azúcar</h3>
            <p>Selección, RFID RC522, validación de peso en balanza, cobro y ciclo apertura/cierre de puerta.</p>
          </div>
        </button>

        <button
          type="button"
          className={`vr-scenario-tab ${scenario === 2 ? 'active' : ''}`}
          onClick={() => setScenario(2)}
        >
          <GlassIcon icon={Scale} color="peach" size="sm" />
          <div className="vr-scenario-tab-copy">
            <h3>Escenario 2 · Azúcar y Fideo</h3>
            <p>Dos productos en una transacción con validación individual y verificación del peso total acumulado.</p>
          </div>
        </button>

        <button
          type="button"
          className={`vr-scenario-tab ${scenario === 3 ? 'active danger-tab' : ''}`}
          onClick={() => setScenario(3)}
        >
          <GlassIcon icon={ShieldAlert} color="coral" size="sm" />
          <div className="vr-scenario-tab-copy">
            <h3>Escenario 3 · Producto Oculto en Mochila</h3>
            <p>Detección de retiro no autorizado sin validación ni cobro con RFID, balanza, puerta, proximidad y cámara IA.</p>
          </div>
        </button>
      </section>

      {/* =========================================================
          4. ÁREA PRINCIPAL DEL ESCENARIO + CÁMARA Y BITÁCORA
         ========================================================= */}
      <div className="vr-workspace-grid">
        {/* COLUMNA PRINCIPAL: FLUJO DEL ESCENARIO ACTIVO */}
        <div>
          {/* -------------------- ESCENARIO 1 -------------------- */}
          {scenario === 1 && (
            <section className="vr-card">
              <div className="vr-card-head">
                <h2>
                  <ShoppingBag size={19} color="var(--coral)" />
                  Escenario 1: Venta de Azúcar
                </h2>
                <button type="button" className="btn-ghost" onClick={resetScenario1} style={{ fontSize: 12, padding: '6px 12px' }}>
                  <RotateCcw size={13} /> Reiniciar
                </button>
              </div>

              <div className="vr-stepper">
                {[
                  { id: 'SELECT', label: '1. Producto' },
                  { id: 'WAIT_RFID', label: '2. RFID RC522' },
                  { id: 'WAIT_WEIGHT', label: '3. Balanza' },
                  { id: 'READY_PAYMENT', label: '4. Cobro' },
                  { id: 'DOOR', label: '5. Puerta' },
                  { id: 'COMPLETED', label: '6. Finalizada' }
                ].map((st, idx) => {
                  const order = ['SELECT', 'WAIT_RFID', 'WAIT_WEIGHT', 'READY_PAYMENT', 'WAIT_DOOR_OPEN', 'WAIT_DOOR_CLOSE', 'COMPLETED']
                  const curIdx = order.indexOf(s1Step)
                  const stepNormIdx = st.id === 'DOOR' ? 4 : st.id === 'COMPLETED' ? 6 : idx
                  const isDone =
                    st.id === 'DOOR'
                      ? curIdx >= 6
                      : curIdx > stepNormIdx || s1Step === 'COMPLETED'
                  const isActive =
                    st.id === 'DOOR'
                      ? s1Step === 'WAIT_DOOR_OPEN' || s1Step === 'WAIT_DOOR_CLOSE'
                      : s1Step === st.id
                  return (
                    <span
                      key={st.id}
                      className={`vr-step-pill ${isDone ? 'done' : isActive ? 'active' : ''}`}
                    >
                      {isDone && <CheckCircle size={12} />}
                      {st.label}
                    </span>
                  )
                })}
              </div>

              {s1Warning && (
                <div className="vr-stage-banner coral">
                  <AlertTriangle size={20} style={{ flexShrink: 0 }} />
                  <div>
                    <strong>Atención · Validación requerida</strong>
                    <p>{s1Warning}</p>
                  </div>
                </div>
              )}

              {/* Paso 1: Selección de producto */}
              <div className="vr-product-box">
                <label htmlFor="s1-prod-select">Producto seleccionado (Azúcar)</label>
                <select
                  id="s1-prod-select"
                  value={s1Product?.id ?? ''}
                  disabled={s1Step !== 'SELECT'}
                  onChange={(e) => setS1ProductId(e.target.value)}
                >
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.image_url || '📦'} {p.name} — {formatBs(p.price)} ({p.expected_weight_g} g)
                    </option>
                  ))}
                </select>
                {s1Product && (
                  <div className="vr-meta-list">
                    <span className="vr-meta-chip">RFID esperado: {s1Product.rfid_uid || s1Product.barcode}</span>
                    <span className="vr-meta-chip">Peso esperado: {s1Product.expected_weight_g} g (±{toleranceG} g)</span>
                    <span className="vr-meta-chip">Precio: {formatBs(s1Product.price)}</span>
                  </div>
                )}
              </div>

              {s1Step === 'SELECT' && (
                <button type="button" className="btn-primary" onClick={startScenario1}>
                  <Radio size={17} /> Iniciar Venta de {s1Product?.name || 'Azúcar'}
                </button>
              )}

              {/* Paso 2: Esperando RFID */}
              {s1Step === 'WAIT_RFID' && (
                <div className="vr-stage-banner">
                  <Radio size={22} style={{ flexShrink: 0 }} />
                  <div>
                    <strong>Paso 2 · Acerque la tarjeta RFID de &ldquo;{s1Product?.name}&rdquo; al lector RC522</strong>
                    <p>
                      Esperando señal física del lector RC522 en Supabase. Se verificará que el UID coincida con{' '}
                      <code>{s1Product?.rfid_uid || s1Product?.barcode}</code>.
                    </p>
                  </div>
                </div>
              )}

              {/* Paso 3: Verificación de peso */}
              {s1Step === 'WAIT_WEIGHT' && (
                <>
                  <div className={`vr-stage-banner ${s1WeightValid ? 'mint' : ''}`}>
                    {s1WeightValid ? (
                      <ShieldCheck size={22} style={{ flexShrink: 0 }} />
                    ) : (
                      <Scale size={22} style={{ flexShrink: 0 }} />
                    )}
                    <div>
                      <strong>
                        {s1WeightValid
                          ? `✓ Peso validado dentro de tolerancia (±${toleranceG} g)`
                          : `Paso 3 · Coloque "${s1Product?.name}" sobre la balanza HX711`}
                      </strong>
                      <p>
                        RFID confirmado: <code>{s1ScannedUid}</code>.{' '}
                        {s1WeightValid
                          ? 'El peso medido coincide con el peso de referencia. Puede continuar al cobro.'
                          : 'El sistema compara en tiempo real el peso físico de la balanza contra el peso esperado.'}
                      </p>
                    </div>
                  </div>

                  <div className="vr-weight-grid">
                    <div className="vr-weight-cell">
                      <span>Peso Esperado</span>
                      <strong>{s1ExpectedG.toFixed(1)} g</strong>
                    </div>
                    <div className="vr-weight-cell">
                      <span>Peso en Balanza</span>
                      <strong style={{ color: s1WeightValid ? 'var(--mint-dark)' : 'var(--coral-dark)' }}>
                        {liveWeightG != null ? `${liveWeightG.toFixed(1)} g` : 'Sin lectura'}
                      </strong>
                    </div>
                    <div className="vr-weight-cell">
                      <span>Diferencia</span>
                      <strong style={{ color: s1WeightValid ? 'var(--mint-dark)' : 'var(--coral-dark)' }}>
                        {s1WeightDiff != null ? `${s1WeightDiff.toFixed(1)} g` : '—'}
                      </strong>
                    </div>
                  </div>

                  <div className="vr-door-cycle">
                    <div className={`vr-door-step ${s1ProximityConfirmed ? 'done' : 'active'}`}>
                      <Activity size={18} />
                      <div>
                        <div>Cercanía al colocar objeto (Proximidad)</div>
                        <small>
                          {s1ProximityConfirmed
                            ? `✓ Confirmada · ${s1ProximityInfo?.label || 'Presencia detectada'}`
                            : `Esperando cercanía (${proximityState.label})`}
                        </small>
                      </div>
                    </div>
                    <div className={`vr-door-step ${!doorState.isOpen ? 'done' : 'active'}`}>
                      {doorState.isOpen ? <DoorOpen size={18} /> : <DoorClosed size={18} />}
                      <div>
                        <div>Estado de puerta para cobro</div>
                        <small>
                          {doorState.isOpen
                            ? '⚠️ Puerta abierta — ciérrela antes de pagar'
                            : '✓ Puerta cerrada (habilitada para cobro)'}
                        </small>
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!s1WeightValid || !s1ProximityConfirmed || doorState.isOpen}
                    onClick={proceedScenario1ToPayment}
                    style={{ opacity: s1WeightValid && s1ProximityConfirmed && !doorState.isOpen ? 1 : 0.55 }}
                  >
                    <Sparkles size={17} />
                    {doorState.isOpen
                      ? 'Cierre la puerta para continuar al cobro'
                      : !s1WeightValid
                        ? 'Esperando peso válido en la balanza...'
                        : !s1ProximityConfirmed
                          ? 'Esperando cercanía al colocar el objeto...'
                          : `Continuar al Cobro (${formatBs(s1Product?.price || 0)})`}
                  </button>
                </>
              )}

              {/* Paso 4: Cobro */}
              {s1Step === 'READY_PAYMENT' && (
                <>
                  <div className="vr-stage-banner mint">
                    <CheckCircle size={22} style={{ flexShrink: 0 }} />
                    <div>
                      <strong>Producto validado · Importe a cobrar: {formatBs(s1Product?.price || 0)}</strong>
                      <p>
                        {s1Product?.name} · RFID <code>{s1ScannedUid}</code> · Peso verificado:{' '}
                        <strong>{(s1ValidatedWeight ?? 0).toFixed(1)} g</strong> · Cercanía confirmada ✓
                      </p>
                    </div>
                  </div>

                  {doorState.isOpen && (
                    <div className="vr-stage-banner critical">
                      <DoorOpen size={22} style={{ flexShrink: 0 }} />
                      <div>
                        <strong>🚫 Pago bloqueado: la puerta está abierta</strong>
                        <p>
                          Por seguridad, la puerta debe permanecer <strong>CERRADA</strong> (señal{' '}
                          <code>{doorOpenValue === 1 ? 0 : 1}</code>) para autorizar el pago. Cierre la puerta para habilitar el botón.
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="vr-payment-methods">
                    {[
                      { id: 'TARJETA', label: 'Tarjeta', Icon: CreditCard },
                      { id: 'QR', label: 'QR Simple', Icon: QrCode },
                      { id: 'EFECTIVO', label: 'Efectivo', Icon: Banknote }
                    ].map(({ id, label, Icon }) => (
                      <button
                        key={id}
                        type="button"
                        className={`vr-pay-method-btn ${s1PaymentMethod === id ? 'selected' : ''}`}
                        onClick={() => setS1PaymentMethod(id)}
                      >
                        <Icon size={16} />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    className="btn-primary"
                    disabled={doorState.isOpen}
                    onClick={confirmScenario1Payment}
                    style={{ opacity: doorState.isOpen ? 0.55 : 1 }}
                  >
                    <CreditCard size={17} />
                    {doorState.isOpen
                      ? 'Pago bloqueado — Cierre la puerta para pagar'
                      : `Confirmar Pago (${formatBs(s1Product?.price || 0)})`}
                  </button>
                </>
              )}

              {/* Paso 5: Verificación de puerta */}
              {(s1Step === 'WAIT_DOOR_OPEN' || s1Step === 'WAIT_DOOR_CLOSE') && (
                <>
                  <div className="vr-stage-banner">
                    {doorState.isOpen ? <DoorOpen size={22} style={{ flexShrink: 0 }} /> : <DoorClosed size={22} style={{ flexShrink: 0 }} />}
                    <div>
                      <strong>
                        {s1Step === 'WAIT_DOOR_OPEN'
                          ? 'Paso 5 · Pago aprobado: abra la puerta para retirar el producto'
                          : 'Paso 5 · Puerta abierta detectada: cierre la puerta para finalizar la venta'}
                      </strong>
                      <p>
                        Estado actual del sensor magnético: <strong>{doorState.label}</strong> (señal{' '}
                        <code>{doorState.rawValue != null ? doorState.rawValue : '—'}</code>). La venta solo se
                        completará cuando se confirme apertura y cierre.
                      </p>
                    </div>
                  </div>

                  <div className="vr-door-cycle">
                    <div className={`vr-door-step ${s1DoorOpenedAt ? 'done' : 'active'}`}>
                      <DoorOpen size={18} />
                      <div>
                        <div>1. Apertura de puerta</div>
                        <small>{s1DoorOpenedAt ? `Confirmada · ${formatExactDateTimeLaPaz(s1DoorOpenedAt)}` : 'Esperando señal de apertura...'}</small>
                      </div>
                    </div>
                    <div className={`vr-door-step ${s1DoorClosedAt ? 'done' : s1Step === 'WAIT_DOOR_CLOSE' ? 'active' : ''}`}>
                      <DoorClosed size={18} />
                      <div>
                        <div>2. Cierre de puerta</div>
                        <small>{s1DoorClosedAt ? `Confirmado · ${formatExactDateTimeLaPaz(s1DoorClosedAt)}` : 'Esperando cierre...'}</small>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {/* Paso 6: Venta completada */}
              {s1Step === 'COMPLETED' && (
                <div className="vr-stage-banner mint">
                  <ShieldCheck size={24} style={{ flexShrink: 0 }} />
                  <div>
                    <strong>¡Venta Real Completada! (Comprobante #{s1CompletedPurchase?.id})</strong>
                    <p>
                      Producto: <strong>{s1Product?.name}</strong> · UID <code>{s1ScannedUid}</code> · Peso
                      medido: <strong>{(s1ValidatedWeight ?? 0).toFixed(1)} g</strong> · Total:{' '}
                      <strong>{formatBs(s1Product?.price || 0)}</strong> ({s1PaymentMethod}) · Ciclo de puerta
                      verificado correctamente.
                    </p>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* -------------------- ESCENARIO 2 -------------------- */}
          {scenario === 2 && (
            <section className="vr-card">
              <div className="vr-card-head">
                <h2>
                  <Scale size={19} color="var(--coral)" />
                  Escenario 2: Venta de Azúcar y Fideo (Peso Acumulado)
                </h2>
                <button type="button" className="btn-ghost" onClick={resetScenario2} style={{ fontSize: 12, padding: '6px 12px' }}>
                  <RotateCcw size={13} /> Reiniciar
                </button>
              </div>

              <div className="vr-stepper">
                {[
                  { id: 'P1_RFID', label: '1. RFID Azúcar' },
                  { id: 'P1_WEIGHT', label: '2. Peso Azúcar' },
                  { id: 'P2_RFID', label: '3. RFID Fideo' },
                  { id: 'P2_WEIGHT', label: '4. Peso Acumulado' },
                  { id: 'READY_PAYMENT', label: '5. Cobro Total' },
                  { id: 'DOOR', label: '6. Puerta' },
                  { id: 'COMPLETED', label: '7. Finalizada' }
                ].map((st) => {
                  const order = ['SELECT', 'P1_RFID', 'P1_WEIGHT', 'P2_RFID', 'P2_WEIGHT', 'READY_PAYMENT', 'WAIT_DOOR_OPEN', 'WAIT_DOOR_CLOSE', 'COMPLETED']
                  const curIdx = order.indexOf(s2Step)
                  const stIdx = st.id === 'DOOR' ? 6 : order.indexOf(st.id)
                  const isDone = st.id === 'DOOR' ? curIdx >= 8 : curIdx > stIdx || s2Step === 'COMPLETED'
                  const isActive =
                    st.id === 'DOOR'
                      ? s2Step === 'WAIT_DOOR_OPEN' || s2Step === 'WAIT_DOOR_CLOSE'
                      : s2Step === st.id
                  return (
                    <span key={st.id} className={`vr-step-pill ${isDone ? 'done' : isActive ? 'active' : ''}`}>
                      {isDone && <CheckCircle size={12} />}
                      {st.label}
                    </span>
                  )
                })}
              </div>

              {s2Warning && (
                <div className="vr-stage-banner coral">
                  <AlertTriangle size={20} style={{ flexShrink: 0 }} />
                  <div>
                    <strong>Validación requerida</strong>
                    <p>{s2Warning}</p>
                  </div>
                </div>
              )}

              <div className="vr-select-grid">
                <div className={`vr-product-box ${s2P1Weight != null ? 'verified' : ''}`}>
                  <label htmlFor="s2-p1-select">Producto 1 (Azúcar)</label>
                  <select
                    id="s2-p1-select"
                    value={s2Prod1?.id ?? ''}
                    disabled={s2Step !== 'SELECT'}
                    onChange={(e) => setS2Prod1Id(e.target.value)}
                  >
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.image_url || '📦'} {p.name} ({p.expected_weight_g} g · {formatBs(p.price)})
                      </option>
                    ))}
                  </select>
                  {s2Prod1 && (
                    <div className="vr-meta-list">
                      <span className="vr-meta-chip">RFID: {s2Prod1.rfid_uid || s2Prod1.barcode}</span>
                      <span className="vr-meta-chip">Esperado: {s2W1} g</span>
                      {s2P1Weight != null && (
                        <span className="vr-meta-chip" style={{ background: '#d7f5ec', color: '#175c4a' }}>
                          ✓ Medido: {s2P1Weight.toFixed(1)} g
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className={`vr-product-box ${s2TotalWeight != null ? 'verified' : ''}`}>
                  <label htmlFor="s2-p2-select">Producto 2 (Fideo)</label>
                  <select
                    id="s2-p2-select"
                    value={s2Prod2?.id ?? ''}
                    disabled={s2Step !== 'SELECT'}
                    onChange={(e) => setS2Prod2Id(e.target.value)}
                  >
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.image_url || '📦'} {p.name} ({p.expected_weight_g} g · {formatBs(p.price)})
                      </option>
                    ))}
                  </select>
                  {s2Prod2 && (
                    <div className="vr-meta-list">
                      <span className="vr-meta-chip">RFID: {s2Prod2.rfid_uid || s2Prod2.barcode}</span>
                      <span className="vr-meta-chip">Esperado: {s2W2} g</span>
                      {s2P2DeltaWeight != null && (
                        <span className="vr-meta-chip" style={{ background: '#d7f5ec', color: '#175c4a' }}>
                          ✓ Incremento: {s2P2DeltaWeight.toFixed(1)} g
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="vr-weight-grid">
                <div className="vr-weight-cell">
                  <span>Peso Esperado Acumulado</span>
                  <strong>{s2ExpectedTotalG.toFixed(1)} g</strong>
                </div>
                <div className="vr-weight-cell">
                  <span>Peso Actual Balanza</span>
                  <strong>{liveWeightG != null ? `${liveWeightG.toFixed(1)} g` : 'Sin lectura'}</strong>
                </div>
                <div className="vr-weight-cell">
                  <span>Importe Total</span>
                  <strong style={{ color: 'var(--coral-dark)' }}>
                    {formatBs(Number(s2Prod1?.price || 0) + Number(s2Prod2?.price || 0))}
                  </strong>
                </div>
              </div>

              {s2Step === 'SELECT' && (
                <button type="button" className="btn-primary" onClick={startScenario2}>
                  <Radio size={17} /> Iniciar Venta Combinada ({s2Prod1?.name} + {s2Prod2?.name})
                </button>
              )}

              {s2Step === 'P1_RFID' && (
                <div className="vr-stage-banner">
                  <Radio size={22} style={{ flexShrink: 0 }} />
                  <div>
                    <strong>Paso 1 · Acerque la tarjeta RFID de &ldquo;{s2Prod1?.name}&rdquo; al lector RC522</strong>
                    <p>Esperando UID <code>{s2Prod1?.rfid_uid || s2Prod1?.barcode}</code> desde Supabase.</p>
                  </div>
                </div>
              )}

              {s2Step === 'P1_WEIGHT' && (
                <>
                  <div className={`vr-stage-banner ${s2P1WeightValid && s2P1ProximityConfirmed ? 'mint' : ''}`}>
                    <Scale size={22} style={{ flexShrink: 0 }} />
                    <div>
                      <strong>Paso 2 · Coloque &ldquo;{s2Prod1?.name}&rdquo; sobre la balanza</strong>
                      <p>
                        Esperado: <strong>{s2W1.toFixed(1)} g</strong> (±{toleranceG} g) · Detectado:{' '}
                        <strong>{liveWeightG != null ? `${liveWeightG.toFixed(1)} g` : 'Sin lectura'}</strong> ·
                        Cercanía al colocar: <strong>{s2P1ProximityConfirmed ? '✓ Confirmada' : 'Esperando proximidad...'}</strong>.
                      </p>
                    </div>
                  </div>
                  <div className="vr-door-cycle">
                    <div className={`vr-door-step ${s2P1ProximityConfirmed ? 'done' : 'active'}`}>
                      <Activity size={18} />
                      <div>
                        <div>Cercanía al colocar {s2Prod1?.name}</div>
                        <small>{s2P1ProximityConfirmed ? '✓ Cercanía presenciada' : `Actual: ${proximityState.label}`}</small>
                      </div>
                    </div>
                    <div className={`vr-door-step ${s2P1WeightValid ? 'done' : 'active'}`}>
                      <Scale size={18} />
                      <div>
                        <div>Peso de {s2Prod1?.name}</div>
                        <small>{s2P1WeightValid ? `✓ ${liveWeightG?.toFixed(1)} g válido` : `Esperado ${s2W1} g ±${toleranceG} g`}</small>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {s2Step === 'P2_RFID' && (
                <div className="vr-stage-banner">
                  <Radio size={22} style={{ flexShrink: 0 }} />
                  <div>
                    <strong>Paso 3 · Mantenga &ldquo;{s2Prod1?.name}&rdquo; en la balanza y acerque el RFID de &ldquo;{s2Prod2?.name}&rdquo;</strong>
                    <p>
                      {s2Prod1?.name} validado en <strong>{s2P1Weight?.toFixed(1)} g</strong> (cercanía ✓). Esperando UID{' '}
                      <code>{s2Prod2?.rfid_uid || s2Prod2?.barcode}</code>.
                    </p>
                  </div>
                </div>
              )}

              {s2Step === 'P2_WEIGHT' && (
                <>
                  <div className={`vr-stage-banner ${s2BothWeightsValid && s2P2ProximityConfirmed ? 'mint' : ''}`}>
                    {s2BothWeightsValid && s2P2ProximityConfirmed ? <ShieldCheck size={22} style={{ flexShrink: 0 }} /> : <Scale size={22} style={{ flexShrink: 0 }} />}
                    <div>
                      <strong>
                        {s2BothWeightsValid && s2P2ProximityConfirmed
                          ? '✓ Ambos productos, peso acumulado y cercanía validados'
                          : `Paso 4 · Coloque "${s2Prod2?.name}" sobre la balanza junto con "${s2Prod1?.name}"`}
                      </strong>
                      <p>
                        Azúcar validado: <strong>{s2P1Weight?.toFixed(1)} g</strong> · Incremento Fideo detectado:{' '}
                        <strong>{s2LiveDeltaP2 != null ? `${s2LiveDeltaP2.toFixed(1)} g` : '—'}</strong> (esperado{' '}
                        {s2W2} g) · Total acumulado:{' '}
                        <strong>{liveWeightG != null ? `${liveWeightG.toFixed(1)} g` : '—'}</strong> vs{' '}
                        <strong>{s2ExpectedTotalG.toFixed(1)} g</strong> (dif.{' '}
                        {s2AccumulatedDiff != null ? `${s2AccumulatedDiff.toFixed(1)} g` : '—'}).
                      </p>
                    </div>
                  </div>

                  <div className="vr-door-cycle">
                    <div className={`vr-door-step ${s2P1ProximityConfirmed && s2P2ProximityConfirmed ? 'done' : 'active'}`}>
                      <Activity size={18} />
                      <div>
                        <div>Cercanía al colocar objetos</div>
                        <small>
                          Azúcar: {s2P1ProximityConfirmed ? '✓' : '⏳'} · Fideo:{' '}
                          {s2P2ProximityConfirmed ? '✓ Confirmada' : `Esperando (${proximityState.label})`}
                        </small>
                      </div>
                    </div>
                    <div className={`vr-door-step ${!doorState.isOpen ? 'done' : 'active'}`}>
                      {doorState.isOpen ? <DoorOpen size={18} /> : <DoorClosed size={18} />}
                      <div>
                        <div>Estado de puerta para cobro</div>
                        <small>
                          {doorState.isOpen
                            ? '⚠️ Puerta abierta — ciérrela antes de pagar'
                            : '✓ Puerta cerrada (habilitada para cobro)'}
                        </small>
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!s2BothWeightsValid || !s2P1ProximityConfirmed || !s2P2ProximityConfirmed || doorState.isOpen}
                    onClick={proceedScenario2ToPayment}
                    style={{
                      opacity:
                        s2BothWeightsValid && s2P1ProximityConfirmed && s2P2ProximityConfirmed && !doorState.isOpen
                          ? 1
                          : 0.55
                    }}
                  >
                    <Sparkles size={17} />
                    {doorState.isOpen
                      ? 'Cierre la puerta para continuar al cobro'
                      : !s2BothWeightsValid
                        ? 'Esperando validación de ambos pesos acumulados...'
                        : !s2P2ProximityConfirmed
                          ? 'Esperando cercanía al colocar el segundo producto...'
                          : `Continuar al Cobro Total (${formatBs(Number(s2Prod1?.price || 0) + Number(s2Prod2?.price || 0))})`}
                  </button>
                </>
              )}

              {s2Step === 'READY_PAYMENT' && (
                <>
                  <div className="vr-stage-banner mint">
                    <CheckCircle size={22} style={{ flexShrink: 0 }} />
                    <div>
                      <strong>
                        Verificación acumulada aprobada · Total:{' '}
                        {formatBs(Number(s2Prod1?.price || 0) + Number(s2Prod2?.price || 0))}
                      </strong>
                      <p>
                        1) {s2Prod1?.name} ({s2P1Weight?.toFixed(1)} g) + 2) {s2Prod2?.name} ({s2P2DeltaWeight?.toFixed(1)} g) ={' '}
                        <strong>{s2TotalWeight?.toFixed(1)} g</strong> totales · Cercanía confirmada ✓.
                      </p>
                    </div>
                  </div>

                  {doorState.isOpen && (
                    <div className="vr-stage-banner critical">
                      <DoorOpen size={22} style={{ flexShrink: 0 }} />
                      <div>
                        <strong>🚫 Pago bloqueado: la puerta está abierta</strong>
                        <p>
                          La puerta debe estar <strong>CERRADA</strong> (señal{' '}
                          <code>{doorOpenValue === 1 ? 0 : 1}</code>) para permitir el cobro de la venta. Cierre la puerta para continuar.
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="vr-payment-methods">
                    {[
                      { id: 'TARJETA', label: 'Tarjeta', Icon: CreditCard },
                      { id: 'QR', label: 'QR Simple', Icon: QrCode },
                      { id: 'EFECTIVO', label: 'Efectivo', Icon: Banknote }
                    ].map(({ id, label, Icon }) => (
                      <button
                        key={id}
                        type="button"
                        className={`vr-pay-method-btn ${s2PaymentMethod === id ? 'selected' : ''}`}
                        onClick={() => setS2PaymentMethod(id)}
                      >
                        <Icon size={16} />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    className="btn-primary"
                    disabled={doorState.isOpen}
                    onClick={confirmScenario2Payment}
                    style={{ opacity: doorState.isOpen ? 0.55 : 1 }}
                  >
                    <CreditCard size={17} />
                    {doorState.isOpen
                      ? 'Pago bloqueado — Cierre la puerta para pagar'
                      : `Confirmar Pago Total (${formatBs(Number(s2Prod1?.price || 0) + Number(s2Prod2?.price || 0))})`}
                  </button>
                </>
              )}

              {(s2Step === 'WAIT_DOOR_OPEN' || s2Step === 'WAIT_DOOR_CLOSE') && (
                <>
                  <div className="vr-stage-banner">
                    {doorState.isOpen ? <DoorOpen size={22} style={{ flexShrink: 0 }} /> : <DoorClosed size={22} style={{ flexShrink: 0 }} />}
                    <div>
                      <strong>
                        {s2Step === 'WAIT_DOOR_OPEN'
                          ? 'Paso 6 · Pago aprobado: abra la puerta para retirar ambos productos'
                          : 'Paso 6 · Puerta abierta: cierre la puerta para concluir la venta'}
                      </strong>
                      <p>
                        Sensor puerta: <strong>{doorState.label}</strong> (señal{' '}
                        <code>{doorState.rawValue != null ? doorState.rawValue : '—'}</code>).
                      </p>
                    </div>
                  </div>

                  <div className="vr-door-cycle">
                    <div className={`vr-door-step ${s2DoorOpenedAt ? 'done' : 'active'}`}>
                      <DoorOpen size={18} />
                      <div>
                        <div>1. Apertura de puerta</div>
                        <small>{s2DoorOpenedAt ? `Confirmada · ${formatExactDateTimeLaPaz(s2DoorOpenedAt)}` : 'Esperando apertura...'}</small>
                      </div>
                    </div>
                    <div className={`vr-door-step ${s2DoorClosedAt ? 'done' : s2Step === 'WAIT_DOOR_CLOSE' ? 'active' : ''}`}>
                      <DoorClosed size={18} />
                      <div>
                        <div>2. Cierre de puerta</div>
                        <small>{s2DoorClosedAt ? `Confirmado · ${formatExactDateTimeLaPaz(s2DoorClosedAt)}` : 'Esperando cierre...'}</small>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {s2Step === 'COMPLETED' && (
                <div className="vr-stage-banner mint">
                  <ShieldCheck size={24} style={{ flexShrink: 0 }} />
                  <div>
                    <strong>¡Venta Combinada Completada! (Comprobante #{s2CompletedPurchase?.id})</strong>
                    <p>
                      {s2Prod1?.name} + {s2Prod2?.name} · Peso total verificado:{' '}
                      <strong>{s2TotalWeight?.toFixed(1)} g</strong> · Total:{' '}
                      <strong>{formatBs(Number(s2Prod1?.price || 0) + Number(s2Prod2?.price || 0))}</strong> (
                      {s2PaymentMethod}) · Apertura y cierre de puerta confirmados.
                    </p>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* -------------------- ESCENARIO 3 -------------------- */}
          {scenario === 3 && (
            <section className="vr-card">
              <div className="vr-card-head">
                <h2>
                  <ShieldAlert size={19} color="var(--coral-dark)" />
                  Escenario 3: Detección de Producto Oculto en Mochila
                </h2>
                <button type="button" className="btn-ghost" onClick={resetScenario3} style={{ fontSize: 12, padding: '6px 12px' }}>
                  <RotateCcw size={13} /> Reiniciar
                </button>
              </div>

              <div className="vr-stepper">
                <span className={`vr-step-pill ${s3Step !== 'IDLE' ? 'done' : 'active'}`}>
                  1. Inicio supervisión
                </span>
                <span className={`vr-step-pill ${s3UnpaidItems.length > 0 ? 'done' : s3Step === 'MONITORING' ? 'active' : ''}`}>
                  2. Detección RFID
                </span>
                <span className={`vr-step-pill ${s3Step === 'UNAUTHORIZED_ALERT' ? 'alert' : s3Step === 'MONITORING' ? 'active' : ''}`}>
                  3. Control mochila / salida
                </span>
                <span className={`vr-step-pill ${s3Step === 'UNAUTHORIZED_ALERT' ? 'alert' : ''}`}>
                  4. Alerta venta no autorizada
                </span>
              </div>

              {s3Step === 'IDLE' && (
                <>
                  <div className="vr-stage-banner">
                    <Backpack size={22} style={{ flexShrink: 0 }} />
                    <div>
                      <strong>Supervisión Anti-Ocultamiento con Sensores Físicos + Cámara IA</strong>
                      <p>
                        Al iniciar, el sistema monitorea en tiempo real el lector RFID RC522, la balanza HX711,
                        el sensor de proximidad, la puerta magnética y la cámara de visión artificial. Si un
                        producto se guarda en una mochila o sale de la zona sin ser pesado y cobrado, se
                        disparará una alerta inmediata de <strong>venta no autorizada</strong>.
                      </p>
                    </div>
                  </div>
                  <button type="button" className="btn-primary" onClick={startScenario3}>
                    <ShieldAlert size={17} /> Iniciar Supervisión Anti-Robo (Escenario 3)
                  </button>
                </>
              )}

              {s3Step === 'MONITORING' && (
                <>
                  <div className="vr-stage-banner">
                    <Radio size={22} style={{ flexShrink: 0 }} />
                    <div>
                      <strong>Supervisión activa · Monitoreando zona de venta y salida</strong>
                      <p>
                        {s3UnpaidItems.length === 0
                          ? 'Esperando identificación de producto por RFID RC522 o detección de ocultamiento en cámara IA...'
                          : `${s3UnpaidItems.length} producto(s) identificado(s) por RFID SIN VALIDAR NI COBRAR. Si se guarda en mochila, pasa nuevamente por la zona RFID o se abre la puerta/retira de la zona, se bloqueará como venta no autorizada.`}
                      </p>
                    </div>
                  </div>

                  {s3UnpaidItems.length > 0 && (
                    <div>
                      <strong style={{ display: 'block', fontSize: 12, marginBottom: 8, color: 'var(--coral-dark)' }}>
                        Productos detectados por RFID pendientes de validación y cobro:
                      </strong>
                      <div className="vr-unpaid-list">
                        {s3UnpaidItems.map((it) => (
                          <div key={it.uid} className="vr-unpaid-item">
                            <div>
                              <strong>{it.product?.name || 'Producto sin catálogo'}</strong>
                              <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                                UID: <code>{it.uid}</code> · Lecturas: {it.scanCount} · Peso esperado:{' '}
                                {it.product?.expected_weight_g ?? '—'} g
                              </div>
                            </div>
                            <span className="vr-live-badge warn">Sin validar / Sin cobrar</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}

              {s3Step === 'UNAUTHORIZED_ALERT' && s3AlertInfo && (
                <>
                  <div className="vr-stage-banner critical">
                    <ShieldAlert size={26} style={{ flexShrink: 0 }} />
                    <div>
                      <strong>🚨 ALERTA: VENTA NO AUTORIZADA — PRODUCTO NO REGISTRADO EN LA COMPRA</strong>
                      <p>
                        Se detectó intento de retiro/ocultamiento de{' '}
                        <strong>{s3AlertInfo.productName}</strong> (UID: <code>{s3AlertInfo.uid}</code>) sin
                        completar pesaje ni cobro. La transacción fue bloqueada y registrada en Supabase.
                      </p>
                    </div>
                  </div>

                  <div className="vr-product-box" style={{ borderColor: 'var(--coral)', background: '#fff8f8' }}>
                    <label>Evidencia y disparadores detectados ({s3AlertInfo.timestamp})</label>
                    <ul style={{ margin: '4px 0 0 18px', fontSize: 12.5, color: '#7d1515', lineHeight: 1.6 }}>
                      {s3AlertInfo.reasons.map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                    {s3AlertInfo.evidenceUrl && (
                      <div style={{ marginTop: 8 }}>
                        <img
                          src={s3AlertInfo.evidenceUrl}
                          alt="Evidencia capturada por cámara IA"
                          style={{ width: '100%', maxHeight: 200, objectFit: 'cover', borderRadius: 10, border: '1.5px solid var(--coral)' }}
                        />
                      </div>
                    )}
                  </div>

                  <div className="vr-actions-row">
                    <button type="button" className="btn-primary" onClick={startScenario3} style={{ width: 'auto', padding: '10px 18px' }}>
                      <RefreshCw size={15} /> Reanudar Supervisión
                    </button>
                    <button type="button" className="btn-ghost" onClick={resetScenario3}>
                      Cerrar Alerta y Reiniciar
                    </button>
                  </div>
                </>
              )}

              {s3Incidents.length > 0 && (
                <div>
                  <strong style={{ display: 'block', fontSize: 12, marginBottom: 6, color: '#3b2829' }}>
                    Incidentes registrados en sesión ({s3Incidents.length})
                  </strong>
                  <div className="vr-log-list" style={{ maxHeight: 150 }}>
                    {s3Incidents.map((inc, idx) => (
                      <div key={idx} className="vr-log-item tone-error">
                        <span className="vr-log-time">{inc.timestamp}</span>
                        <strong>{inc.productName} ({inc.uid})</strong>
                        <span>{inc.reasons.join(' · ')}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>

        {/* COLUMNA DERECHA: CÁMARA DEL LOCAL + BITÁCORA EN VIVO */}
        <aside className="vr-side-stack">
          {/* Cámara de Supervisión IA */}
          <div className="vr-card">
            <div className="vr-card-head">
              <h2 style={{ fontSize: 15 }}>
                <Camera size={17} color="var(--coral)" />
                Cámara de Supervisión IA
              </h2>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    if (alarmMuted) {
                      setAlarmMuted(false)
                    } else {
                      playLoudCameraAlarm({ pulses: 2, volume: 0.95 })
                    }
                  }}
                  style={{ padding: '5px 8px', fontSize: 11, color: 'var(--coral-dark)' }}
                  title="Probar alarma sonora fuerte de la cámara"
                >
                  <Volume2 size={13} /> Probar Alarma
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    stopLoudAlarm()
                    setAlarmMuted((m) => !m)
                  }}
                  style={{ padding: '5px 8px', fontSize: 11 }}
                  title={alarmMuted ? 'Activar alarma sonora fuerte' : 'Silenciar alarma'}
                >
                  {alarmMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                  <span>{alarmMuted ? 'Silenciada' : 'Sonido ON'}</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    setShowVisionConfig((p) => !p)
                    setVisionUrlInput(visionApiUrl)
                  }}
                  style={{ padding: '5px 8px', fontSize: 11 }}
                  title="Configurar URL de cámara (local o túnel HTTPS para Vercel)"
                >
                  <Settings size={13} /> URL
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    setShowCameraFeed((p) => !p)
                    setVideoError(false)
                    setFeedNonce((n) => n + 1)
                  }}
                  style={{ padding: '5px 8px', fontSize: 11 }}
                >
                  {showCameraFeed ? 'Ocultar' : 'Mostrar'}
                </button>
              </div>
            </div>

            {showVisionConfig && (
              <form onSubmit={handleSaveVisionUrl} style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <input
                  type="url"
                  value={visionUrlInput}
                  onChange={(e) => setVisionUrlInput(e.target.value)}
                  placeholder="https://tu-tunel.trycloudflare.com o http://127.0.0.1:8080"
                  style={{ flex: 1, minWidth: 160, padding: '6px 9px', borderRadius: 8, border: '1.5px solid #ffca88', fontSize: 11.5 }}
                />
                <button type="submit" className="btn-primary" style={{ width: 'auto', padding: '6px 12px', fontSize: 11.5 }}>
                  Guardar
                </button>
              </form>
            )}

            {showCameraFeed && (
              <div className="vr-camera-frame">
                {!isCameraReady || videoError ? (
                  <div className="vr-camera-placeholder">
                    <Camera size={24} />
                    <strong>
                      {visionOnline ? 'Conectando cámara del local...' : 'Esperando servicio de cámara IA'}
                    </strong>
                    <span>{visionApiUrl || 'Sin URL configurada'}</span>
                  </div>
                ) : (
                  <img
                    key={`${visionApiUrl}-${feedNonce}`}
                    src={`${visionApiUrl}/video_feed?t=${feedNonce}`}
                    alt="Cámara de supervisión de Venta Real"
                    onError={() => setVideoError(true)}
                  />
                )}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 11.5 }}>
              <span style={{ color: 'var(--muted)', fontWeight: 700 }}>
                Acción: <strong style={{ color: isVisionBagOrConcealment ? 'var(--coral-dark)' : '#3b2829' }}>{visionAction}</strong>
              </span>
              <span className={`vr-live-badge ${isVisionBagOrConcealment ? 'warn' : isCameraReady ? 'on' : 'wait'}`}>
                Riesgo {Math.round(visionRisk * 100)}%
              </span>
            </div>
          </div>

          {/* Bitácora en vivo de eventos */}
          <div className="vr-card">
            <div className="vr-card-head">
              <h2 style={{ fontSize: 15 }}>
                <Activity size={17} color="var(--mint-dark)" />
                Bitácora de Eventos
              </h2>
              {eventLog.length > 0 && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setEventLog([])}
                  style={{ padding: '4px 8px', fontSize: 11 }}
                >
                  Limpiar
                </button>
              )}
            </div>

            {eventLog.length === 0 ? (
              <p style={{ fontSize: 12, color: 'var(--muted)', margin: 0 }}>
                Los eventos de RFID RC522, balanza HX711, puerta, proximidad y alertas aparecerán aquí en tiempo real.
              </p>
            ) : (
              <div className="vr-log-list">
                {eventLog.map((ev) => (
                  <div key={ev.id} className={`vr-log-item tone-${ev.tone}`}>
                    <span className="vr-log-time">{ev.time}</span>
                    <span>{ev.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}
