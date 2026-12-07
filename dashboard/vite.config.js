import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function checkVisionHealth(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
      res.resume()
      resolve(res.statusCode >= 200 && res.statusCode < 500)
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
  })
}

function autoVisionServicePlugin() {
  let visionProc = null
  let cleanedUp = false

  function stopVisionProc() {
    if (cleanedUp || !visionProc || visionProc.killed) return
    cleanedUp = true
    const pid = visionProc.pid
    visionProc = null
    if (!pid) return

    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        })
      } else {
        process.kill(pid, 'SIGTERM')
      }
    } catch {}
  }

  return {
    name: 'auto-vision-ia-service',
    apply: 'serve',
    configureServer(server) {
      if (process.env.DISABLE_AUTO_VISION === '1') return

      const rawUrl = process.env.VITE_VISION_API_URL || 'http://127.0.0.1:8080'
      let port = 8080
      try {
        const parsed = new URL(rawUrl)
        if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) return
        if (parsed.port) port = Number(parsed.port) || 8080
      } catch {}

      const repoRoot = path.resolve(__dirname, '..')
      const deployWebDir = path.join(repoRoot, 'deploy_web')
      const serverScript = path.join(deployWebDir, 'app', 'server.py')
      if (!fs.existsSync(serverScript)) {
        console.warn(`[Vision IA] No se encontro ${serverScript}; omitiendo inicio automatico.`)
        return
      }

      const venvRel =
        process.platform === 'win32'
          ? path.join('Scripts', 'python.exe')
          : path.join('bin', 'python')
      const pythonCandidates = [
        path.join(deployWebDir, '.venv', venvRel),
        path.join(repoRoot, '.venv-vision', venvRel),
        path.join(repoRoot, '.venv', venvRel)
      ]
      const pythonBin = pythonCandidates.find((p) => fs.existsSync(p)) || 'python'

      let supportsAutoSource = false
      try {
        const engineSrc = fs.readFileSync(path.join(deployWebDir, 'app', 'vision_engine.py'), 'utf8')
        supportsAutoSource = engineSrc.includes('requested_source')
      } catch {}
      const sourceArg = process.env.VISION_SOURCE || (supportsAutoSource ? 'auto' : '0')

      server.httpServer?.once('close', stopVisionProc)
      process.once('SIGINT', stopVisionProc)
      process.once('SIGTERM', stopVisionProc)
      process.once('exit', stopVisionProc)

      checkVisionHealth(port).then((alreadyUp) => {
        if (alreadyUp) {
          console.log(`[Vision IA] Servicio ya activo en http://127.0.0.1:${port}`)
          return
        }

        console.log(
          `[Vision IA] Levantando automaticamente servicio de camara (${sourceArg}) en http://127.0.0.1:${port}...`
        )
        const child = spawn(
          pythonBin,
          ['-u', path.join('app', 'server.py'), '--source', sourceArg, '--port', String(port)],
          {
            cwd: deployWebDir,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
          }
        )
        visionProc = child

        child.stdout?.on('data', (chunk) => {
          const text = String(chunk).trim()
          if (text) console.log(`[Vision IA] ${text}`)
        })
        child.stderr?.on('data', (chunk) => {
          const text = String(chunk).trim()
          if (text) console.warn(`[Vision IA] ${text}`)
        })
        child.on('error', (err) => {
          console.error(`[Vision IA] Error al iniciar Python (${pythonBin}):`, err.message)
        })
        child.on('exit', (code) => {
          if (!cleanedUp && code !== 0 && code !== null) {
            console.warn(`[Vision IA] Proceso detenido con codigo ${code}`)
          }
          if (visionProc === child) visionProc = null
        })
      })
    }
  }
}

export default defineConfig({
  plugins: [react(), autoVisionServicePlugin()],
  server: {
    port: 5173,
    open: true
  }
})
