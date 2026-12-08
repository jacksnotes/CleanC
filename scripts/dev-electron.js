const { spawn } = require('child_process')
const http = require('http')
const path = require('path')

const vitePkgDir = path.dirname(require.resolve('vite/package.json'))
const viteCli = path.join(vitePkgDir, 'bin', 'vite.js')
const electronBin = require('electron')
const rootDir = path.resolve(__dirname, '..')

let viteProc = null
let electronProc = null
let shuttingDown = false
let electronStarted = false

function stripAnsi(str) {
    return str.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '')
}

function checkUrlReady(url) {
    return new Promise((resolve) => {
        const req = http.get(url, { agent: false, timeout: 1000 }, (res) => {
            res.resume()
            resolve(res.statusCode >= 200 && res.statusCode < 500)
        })
        req.on('error', () => resolve(false))
        req.on('timeout', () => {
            req.destroy()
            resolve(false)
        })
    })
}

async function waitUntilReady(url, timeoutMs = 15000) {
    const start = Date.now()
    while (!shuttingDown && Date.now() - start < timeoutMs) {
        if (await checkUrlReady(url)) return true
        await new Promise((r) => setTimeout(r, 200))
    }
    return false
}

function killProcessTree(proc) {
    if (!proc || proc.killed || proc.exitCode !== null) return
    try {
        if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true
            })
        } else {
            proc.kill('SIGTERM')
        }
    } catch { }
}

function shutdown(exitCode = 0) {
    if (shuttingDown) return
    shuttingDown = true
    killProcessTree(electronProc)
    killProcessTree(viteProc)
    setTimeout(() => process.exit(exitCode), 150)
}

async function startElectron(devUrl) {
    if (electronStarted || shuttingDown) return
    electronStarted = true

    const ready = await waitUntilReady(devUrl)
    if (!ready) {
        console.error(`[dev] Vite server did not become ready at ${devUrl}`)
        shutdown(1)
        return
    }

    const electronEnv = {
        ...process.env,
        VITE_DEV_SERVER_URL: devUrl
    }
    // IDE terminals may inject ELECTRON_RUN_AS_NODE=1, which forces Electron into plain Node mode without a GUI window.
    delete electronEnv.ELECTRON_RUN_AS_NODE

    console.log(`[dev] Launching Electron (${devUrl})...`)
    electronProc = spawn(electronBin, ['.'], {
        cwd: rootDir,
        stdio: 'inherit',
        env: electronEnv,
        windowsHide: false
    })

    electronProc.on('error', (err) => {
        console.error('[dev] Failed to launch Electron:', err.message)
        shutdown(1)
    })

    electronProc.on('exit', (code) => {
        shutdown(code ?? 0)
    })
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

viteProc = spawn(process.execPath, [viteCli, '--host', '127.0.0.1', '--port', '5173'], {
    cwd: rootDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
    windowsHide: true
})

let stdoutBuffer = ''
viteProc.stdout.on('data', (chunk) => {
    process.stdout.write(chunk)
    if (electronStarted) return
    stdoutBuffer += stripAnsi(chunk.toString())
    const match = stdoutBuffer.match(/Local:\s+(http:\/\/[^\s/]+:\d+)/)
    if (match) {
        startElectron(match[1])
    }
})

viteProc.stderr.on('data', (chunk) => {
    process.stderr.write(chunk)
})

viteProc.on('error', (err) => {
    console.error('[dev] Failed to start Vite:', err.message)
    shutdown(1)
})

viteProc.on('exit', (code) => {
    if (!shuttingDown && !electronStarted) {
        console.error(`[dev] Vite exited early with code ${code}`)
        shutdown(code ?? 1)
    }
})
