// ============================================================================
// SISTEMA DE ALARMA SONORA FUERTE PARA CÁMARA IA Y ALERTAS DE SEGURIDAD
// Usa Web Audio API con osciladores duales + compresor de dinámica para lograr
// un tono de notificación fuerte y claro sin depender de archivos externos.
// ============================================================================

let sharedAudioCtx = null
let activeStopTimer = null
let activeNodes = []
let unlockBound = false

function getAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext
  if (!Ctx) return null
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new Ctx()
  }
  return sharedAudioCtx
}

/**
 * Desbloquea el AudioContext en la primera interacción del usuario para que
 * la alarma fuerte pueda sonar automáticamente cuando la cámara detecte un evento.
 */
export function ensureAudioUnlocked() {
  if (unlockBound || typeof window === 'undefined') return
  unlockBound = true

  const unlock = () => {
    try {
      const ctx = getAudioContext()
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {})
      }
    } catch {}
  }

  window.addEventListener('pointerdown', unlock, { passive: true })
  window.addEventListener('keydown', unlock, { passive: true })
  window.addEventListener('touchstart', unlock, { passive: true })
}

export function stopLoudAlarm() {
  if (activeStopTimer) {
    clearTimeout(activeStopTimer)
    activeStopTimer = null
  }
  activeNodes.forEach((node) => {
    try {
      node.stop?.()
    } catch {}
    try {
      node.disconnect?.()
    } catch {}
  })
  activeNodes = []
}

/**
 * Reproduce una notificación de alarma fuerte (sirena bitonal de 4 pulsos, ~2.4 s)
 * cuando la cámara de visión artificial detecta ocultamiento o venta no autorizada.
 */
export function playLoudCameraAlarm({ pulses = 4, volume = 0.92 } = {}) {
  try {
    ensureAudioUnlocked()
    const ctx = getAudioContext()
    if (!ctx) return false

    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {})
    }

    stopLoudAlarm()

    const compressor = ctx.createDynamicsCompressor()
    compressor.threshold.setValueAtTime(-12, ctx.currentTime)
    compressor.knee.setValueAtTime(10, ctx.currentTime)
    compressor.ratio.setValueAtTime(8, ctx.currentTime)
    compressor.attack.setValueAtTime(0.003, ctx.currentTime)
    compressor.release.setValueAtTime(0.15, ctx.currentTime)

    const masterGain = ctx.createGain()
    masterGain.gain.setValueAtTime(Math.min(1.0, Math.max(0.2, volume)), ctx.currentTime)
    masterGain.connect(compressor)
    compressor.connect(ctx.destination)

    const now = ctx.currentTime
    const pulseDur = 0.42
    const gapDur = 0.14
    const totalDur = pulses * (pulseDur + gapDur)

    for (let i = 0; i < pulses; i++) {
      const start = now + i * (pulseDur + gapDur)
      const mid = start + pulseDur * 0.5
      const end = start + pulseDur

      // Oscilador principal (sawtooth penetrante)
      const osc1 = ctx.createOscillator()
      osc1.type = 'sawtooth'
      osc1.frequency.setValueAtTime(920, start)
      osc1.frequency.setValueAtTime(1380, mid)

      // Oscilador secundario (square para mayor volumen percibido)
      const osc2 = ctx.createOscillator()
      osc2.type = 'square'
      osc2.frequency.setValueAtTime(460, start)
      osc2.frequency.setValueAtTime(690, mid)

      const env = ctx.createGain()
      env.gain.setValueAtTime(0.001, start)
      env.gain.linearRampToValueAtTime(0.85, start + 0.02)
      env.gain.setValueAtTime(0.85, end - 0.03)
      env.gain.exponentialRampToValueAtTime(0.001, end)

      osc1.connect(env)
      osc2.connect(env)
      env.connect(masterGain)

      osc1.start(start)
      osc2.start(start)
      osc1.stop(end + 0.02)
      osc2.stop(end + 0.02)

      activeNodes.push(osc1, osc2, env)
    }

    activeNodes.push(masterGain, compressor)
    activeStopTimer = setTimeout(() => {
      activeNodes = []
      activeStopTimer = null
    }, Math.ceil(totalDur * 1000) + 150)

    return true
  } catch {
    return false
  }
}

/**
 * Tono de advertencia moderado-fuerte (p. ej. puerta abierta al intentar pagar).
 */
export function playDoorBlockedWarning() {
  try {
    ensureAudioUnlocked()
    const ctx = getAudioContext()
    if (!ctx) return
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {})
    }

    const now = ctx.currentTime
    ;[0, 0.22].forEach((offset) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'square'
      osc.frequency.setValueAtTime(340, now + offset)
      gain.gain.setValueAtTime(0.42, now + offset)
      gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.18)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + offset)
      osc.stop(now + offset + 0.19)
    })
  } catch {}
}
