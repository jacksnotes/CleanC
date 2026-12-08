const fs = require('fs')
const path = require('path')
const os = require('os')
const { exec } = require('child_process')

const CONFIG_DIR = path.join(os.homedir(), 'AppData', 'Local', 'CleanC')
const CONFIG_PATH = path.join(CONFIG_DIR, 'ai-config.json')

const DEFAULT_CONFIG = {
    provider: 'openai', // 'openai' | 'ollama'
    openai: {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini'
    },
    ollama: {
        baseUrl: 'http://127.0.0.1:11434',
        model: 'qwen2.5:7b'
    }
}

function loadAIConfig() {
    try {
        if (fs.existsSync(CONFIG_PATH)) {
            const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
            return {
                provider: raw.provider === 'ollama' ? 'ollama' : 'openai',
                openai: { ...DEFAULT_CONFIG.openai, ...(raw.openai || {}) },
                ollama: { ...DEFAULT_CONFIG.ollama, ...(raw.ollama || {}) }
            }
        }
    } catch (e) {
        console.error('[AI] Failed to load config:', e.message)
    }
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG))
}

function saveAIConfig(newConfig) {
    try {
        if (!fs.existsSync(CONFIG_DIR)) {
            fs.mkdirSync(CONFIG_DIR, { recursive: true })
        }
        const merged = {
            provider: newConfig?.provider === 'ollama' ? 'ollama' : 'openai',
            openai: { ...DEFAULT_CONFIG.openai, ...(newConfig?.openai || {}) },
            ollama: { ...DEFAULT_CONFIG.ollama, ...(newConfig?.ollama || {}) }
        }
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8')
        return { success: true, config: merged }
    } catch (e) {
        return { success: false, error: e.message }
    }
}

function runPowerShell(script, timeout = 4000) {
    return new Promise((resolve) => {
        const encoded = Buffer.from(script, 'utf16le').toString('base64')
        exec(
            `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
            { timeout, maxBuffer: 2 * 1024 * 1024 },
            (err, stdout) => {
                if (err) return resolve('')
                resolve((stdout || '').trim())
            }
        )
    })
}

async function getSystemContext() {
    const appScript = `
        $paths = @(
            'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
            'HKLM:\\Software\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
            'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
        )
        Get-ItemProperty $paths -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName } |
            Select-Object -ExpandProperty DisplayName -Unique |
            ConvertTo-Json -Compress
    `
    const procScript = `
        Get-Process -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty ProcessName -Unique |
            ConvertTo-Json -Compress
    `

    const [appsRaw, procsRaw] = await Promise.all([
        runPowerShell(appScript, 5000),
        runPowerShell(procScript, 4000)
    ])

    let installedApps = []
    let runningProcesses = []

    try {
        const parsed = JSON.parse(appsRaw || '[]')
        installedApps = Array.isArray(parsed) ? parsed : [parsed]
    } catch { }

    try {
        const parsed = JSON.parse(procsRaw || '[]')
        runningProcesses = Array.isArray(parsed) ? parsed : [parsed]
    } catch { }

    return {
        installedApps: installedApps.filter(Boolean).map(String),
        runningProcesses: runningProcesses.filter(Boolean).map(String)
    }
}

function daysBetween(dateMs, nowMs) {
    if (!dateMs) return null
    return Math.max(0, Math.floor((nowMs - dateMs) / (24 * 60 * 60 * 1000)))
}

function tokenizeName(name) {
    return name
        .replace(/\.[^.]+$/, '')
        .toLowerCase()
        .split(/[\s._\-()\[\]{}]+/)
        .filter(tok => tok.length >= 3 && !/^(setup|install|installer|win64|win32|x64|x86|amd64|final|release|v\d+|\d+)$/.test(tok))
}

function matchKeywords(tokens, list, limit = 6) {
    if (!tokens.length || !list.length) return []
    const matched = []
    for (const item of list) {
        const lower = item.toLowerCase()
        if (tokens.some(t => lower.includes(t))) {
            matched.push(item)
            if (matched.length >= limit) break
        }
    }
    return matched
}

function inspectParentContext(targetPath, targetName) {
    const parentDir = path.dirname(targetPath)
    const stem = targetName.replace(/\.[^.]+$/, '').toLowerCase()
    const result = {
        parentDir,
        siblingCount: 0,
        hasExtractedMatchingFolder: false,
        projectMarkers: [],
        siblingSample: []
    }

    const PROJECT_MARKERS = new Set([
        '.git', 'package.json', 'pyproject.toml', 'requirements.txt',
        'cargo.toml', 'pom.xml', 'build.gradle', 'go.mod', 'readme.md'
    ])

    try {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true })
        result.siblingCount = entries.length

        for (const entry of entries) {
            const lower = entry.name.toLowerCase()
            if (PROJECT_MARKERS.has(lower)) {
                result.projectMarkers.push(entry.name)
            }
            if (entry.name !== targetName && entry.isDirectory() && stem.length >= 3) {
                if (lower === stem || lower.startsWith(stem + ' ') || lower.startsWith(stem + '-') || lower.startsWith(stem + '_')) {
                    result.hasExtractedMatchingFolder = true
                }
            }
            if (result.siblingSample.length < 20 && entry.name !== targetName) {
                try {
                    const s = fs.statSync(path.join(parentDir, entry.name))
                    result.siblingSample.push({
                        name: entry.name,
                        isDir: entry.isDirectory(),
                        sizeMB: entry.isFile() ? Number((s.size / 1e6).toFixed(1)) : undefined,
                        modifiedAt: s.mtime.toISOString().slice(0, 10)
                    })
                } catch {
                    result.siblingSample.push({ name: entry.name, isDir: entry.isDirectory() })
                }
            }
        }
    } catch { }

    return result
}

function inspectVenvProject(filePath) {
    const match = filePath.match(/^(.*?[\\\/]\.?venv)(?:[\\\/]|$)/i)
    if (!match) return null

    const venvRoot = match[1]
    const projectRoot = path.dirname(venvRoot)
    const info = {
        venvRoot,
        projectRoot,
        projectMarkers: [],
        newestCodeFileModifiedDays: null
    }

    const now = Date.now()
    try {
        const entries = fs.readdirSync(projectRoot, { withFileTypes: true })
        let newestMtime = 0
        for (const entry of entries) {
            const lower = entry.name.toLowerCase()
            if (['pyproject.toml', 'requirements.txt', 'setup.py', '.git', 'main.py', 'app.py'].includes(lower)) {
                info.projectMarkers.push(entry.name)
            }
            if (entry.isFile() && /\.(py|ipynb|toml|yaml|yml|json)$/i.test(lower)) {
                try {
                    const s = fs.statSync(path.join(projectRoot, entry.name))
                    if (s.mtimeMs > newestMtime) newestMtime = s.mtimeMs
                } catch { }
            }
        }
        if (newestMtime > 0) {
            info.newestCodeFileModifiedDays = daysBetween(newestMtime, now)
        }
    } catch { }

    return info
}

function inspectDirectoryContents(dirPath) {
    const summary = {
        topEntries: [],
        sampledFiles: 0,
        newestMtime: null,
        extensions: {}
    }

    const queue = [{ dir: dirPath, depth: 0 }]
    let newestMs = 0

    while (queue.length > 0 && summary.sampledFiles < 300) {
        const { dir, depth } = queue.shift()
        try {
            const entries = fs.readdirSync(dir, { withFileTypes: true })
            for (const entry of entries) {
                const full = path.join(dir, entry.name)
                try {
                    const s = fs.statSync(full)
                    if (s.mtimeMs > newestMs) newestMs = s.mtimeMs

                    if (depth === 0 && summary.topEntries.length < 20) {
                        summary.topEntries.push({
                            name: entry.name,
                            isDir: entry.isDirectory(),
                            sizeMB: entry.isFile() ? Number((s.size / 1e6).toFixed(1)) : undefined,
                            modifiedAt: s.mtime.toISOString().slice(0, 10)
                        })
                    }

                    if (entry.isFile()) {
                        summary.sampledFiles++
                        const ext = path.extname(entry.name).toLowerCase() || '(none)'
                        summary.extensions[ext] = (summary.extensions[ext] || 0) + 1
                    } else if (entry.isDirectory() && depth < 2 && queue.length < 40) {
                        queue.push({ dir: full, depth: depth + 1 })
                    }
                } catch { }
            }
        } catch { }
    }

    if (newestMs > 0) {
        summary.newestMtime = new Date(newestMs).toISOString().slice(0, 10)
        summary.daysSinceNewestInternalFile = daysBetween(newestMs, Date.now())
    }
    return summary
}

async function inspectZipManifest(zipPath) {
    const escaped = zipPath.replace(/'/g, "''")
    const script = `
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $z = [System.IO.Compression.ZipFile]::OpenRead('${escaped}')
        try {
            $total = $z.Entries.Count
            $sample = $z.Entries | Select-Object -First 25 | ForEach-Object { $_.FullName }
            @{ totalEntries = $total; sampleEntries = @($sample) } | ConvertTo-Json -Compress
        } finally {
            $z.Dispose()
        }
    `
    const raw = await runPowerShell(script, 3500)
    if (!raw) return null
    try {
        return JSON.parse(raw)
    } catch {
        return null
    }
}

async function gatherLocalEvidence(item, systemContext) {
    const filePath = item.path
    if (!fs.existsSync(filePath)) {
        return { exists: false, path: filePath }
    }

    const now = Date.now()
    const stats = fs.statSync(filePath)
    const ext = path.extname(item.name).toLowerCase()
    const tokens = tokenizeName(item.name)

    const evidence = {
        exists: true,
        name: item.name,
        path: filePath,
        isDirectory: item.isDirectory,
        sizeMB: Number((item.size / (1024 * 1024)).toFixed(1)),
        extension: ext || '(folder)',
        createdAt: stats.birthtime.toISOString().slice(0, 10),
        modifiedAt: stats.mtime.toISOString().slice(0, 10),
        accessedAt: stats.atime.toISOString().slice(0, 10),
        daysSinceModified: daysBetween(stats.mtimeMs, now),
        daysSinceAccessed: daysBetween(stats.atimeMs, now),
        locationFlags: {
            inDownloads: /[\\\/]Downloads([\\\/]|$)/i.test(filePath),
            inDesktop: /[\\\/]Desktop([\\\/]|$)/i.test(filePath),
            inDocuments: /[\\\/]Documents([\\\/]|$)/i.test(filePath),
            inVideosOrPictures: /[\\\/](Videos|Pictures|Music)([\\\/]|$)/i.test(filePath),
            inAppData: /[\\\/]AppData([\\\/]|$)/i.test(filePath),
            isModelWeight: ['.safetensors', '.ckpt', '.bin', '.pth', '.gguf', '.onnx'].includes(ext),
            isDiskImageOrArchive: ['.iso', '.zip', '.rar', '.7z', '.tar', '.gz'].includes(ext)
        },
        parentContext: inspectParentContext(filePath, item.name),
        matchedInstalledApps: matchKeywords(tokens, systemContext.installedApps),
        matchedRunningProcesses: matchKeywords(tokens, systemContext.runningProcesses)
    }

    const venvInfo = inspectVenvProject(filePath)
    if (venvInfo) {
        evidence.venvProjectContext = venvInfo
    }

    if (item.isDirectory) {
        evidence.directorySummary = inspectDirectoryContents(filePath)
    } else if (ext === '.zip') {
        const zipManifest = await inspectZipManifest(filePath)
        if (zipManifest) {
            evidence.zipManifest = zipManifest
        }
    }

    return evidence
}

function executeFollowUpProbe(probeType, targetPath) {
    if (!targetPath || typeof targetPath !== 'string') {
        return { error: 'Invalid targetPath' }
    }
    const resolved = path.resolve(targetPath)
    if (!/^c:\\/i.test(resolved)) {
        return { error: 'Only C:\\ paths can be probed' }
    }
    if (/[\\\/]Windows[\\\/]System32[\\\/]config/i.test(resolved)) {
        return { error: 'Protected system config path' }
    }
    if (!fs.existsSync(resolved)) {
        return { exists: false, path: resolved }
    }

    try {
        const s = fs.statSync(resolved)
        if (probeType === 'list_dir' && s.isDirectory()) {
            const entries = fs.readdirSync(resolved, { withFileTypes: true }).slice(0, 30)
            return {
                path: resolved,
                entries: entries.map(e => {
                    try {
                        const es = fs.statSync(path.join(resolved, e.name))
                        return {
                            name: e.name,
                            isDir: e.isDirectory(),
                            sizeMB: e.isFile() ? Number((es.size / 1e6).toFixed(1)) : undefined,
                            modifiedAt: es.mtime.toISOString().slice(0, 10)
                        }
                    } catch {
                        return { name: e.name, isDir: e.isDirectory() }
                    }
                })
            }
        }
        return {
            path: resolved,
            isDir: s.isDirectory(),
            sizeMB: Number((s.size / 1e6).toFixed(1)),
            modifiedAt: s.mtime.toISOString().slice(0, 10),
            accessedAt: s.atime.toISOString().slice(0, 10)
        }
    } catch (e) {
        return { error: e.message }
    }
}

function getOpenAIEndpoints(baseUrl) {
    const cleaned = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '')
    if (cleaned.endsWith('/chat/completions')) return [cleaned]
    try {
        const u = new URL(cleaned)
        if (!u.pathname || u.pathname === '/') {
            return [`${cleaned}/v1/chat/completions`, `${cleaned}/chat/completions`]
        }
    } catch { }
    return [`${cleaned}/chat/completions`]
}

function normalizeOpenAIBaseUrl(baseUrl) {
    return getOpenAIEndpoints(baseUrl)[0]
}

function normalizeOllamaBaseUrl(baseUrl) {
    return (baseUrl || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '')
}

async function readStreamedLines(res, onLine) {
    if (!res.body || typeof res.body.getReader !== 'function') {
        const text = await res.text()
        for (const line of text.split(/\r?\n/)) {
            if (line) onLine(line)
        }
        return
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''

    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split(/\r?\n/)
            buffer = lines.pop() ?? ''
            for (const line of lines) {
                if (line) onLine(line)
            }
        }

        buffer += decoder.decode()
        if (buffer) {
            for (const line of buffer.split(/\r?\n/)) {
                if (line) onLine(line)
            }
        }
    } finally {
        try { await reader.cancel() } catch { }
    }
}

async function readOpenAIResponse(res) {
    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        const data = await res.json()
        if (data?.error) {
            throw new Error(data.error.message || JSON.stringify(data.error))
        }
        return data?.choices?.[0]?.message?.content || ''
    }

    const chunks = []
    const rawLines = []
    await readStreamedLines(res, (line) => {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith(':')) return
        if (!trimmed.startsWith('data:')) {
            rawLines.push(trimmed)
            return
        }

        const payload = trimmed.slice(5).trim()
        if (!payload || payload === '[DONE]') return

        let parsed
        try {
            parsed = JSON.parse(payload)
        } catch {
            return
        }
        if (parsed?.error) {
            throw new Error(parsed.error.message || JSON.stringify(parsed.error))
        }
        const delta = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content
        if (typeof delta === 'string') {
            chunks.push(delta)
        }
    })

    if (chunks.length === 0 && rawLines.length > 0) {
        try {
            const fallback = JSON.parse(rawLines.join('\n'))
            if (fallback?.error) {
                throw new Error(fallback.error.message || JSON.stringify(fallback.error))
            }
            return fallback?.choices?.[0]?.message?.content || ''
        } catch (e) {
            if (e.message && !e.message.includes('JSON')) throw e
        }
    }

    return chunks.join('')
}

async function readOllamaStreamResponse(res) {
    const chunks = []
    await readStreamedLines(res, (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let parsed
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            return
        }
        if (parsed?.error) {
            throw new Error(typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error))
        }
        if (typeof parsed?.message?.content === 'string') {
            chunks.push(parsed.message.content)
        }
    })
    return chunks.join('')
}

async function callLLM(config, messages, signal) {
    if (config.provider === 'ollama') {
        const endpoint = `${normalizeOllamaBaseUrl(config.ollama.baseUrl)}/api/chat`
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: config.ollama.model || 'qwen2.5:7b',
                messages,
                stream: true,
                options: { temperature: 0.1 }
            }),
            signal
        })
        if (!res.ok) {
            const text = await res.text().catch(() => '')
            throw new Error(`Ollama HTTP ${res.status}: ${text.slice(0, 200)}`)
        }
        return await readOllamaStreamResponse(res)
    }

    const endpoints = getOpenAIEndpoints(config.openai.baseUrl)
    const headers = { 'Content-Type': 'application/json' }
    if (config.openai.apiKey && config.openai.apiKey.trim()) {
        headers.Authorization = `Bearer ${config.openai.apiKey.trim()}`
    }

    const body = JSON.stringify({
        model: config.openai.model || 'gpt-4o-mini',
        messages,
        stream: true,
        temperature: 0.1
    })

    let res
    for (let i = 0; i < endpoints.length; i++) {
        res = await fetch(endpoints[i], { method: 'POST', headers, body, signal })
        if (res.status !== 404 || i === endpoints.length - 1) break
    }

    if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`API HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
    return await readOpenAIResponse(res)
}

function extractJsonObject(text) {
    if (!text) return null
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
    const candidate = fenced ? fenced[1].trim() : text.trim()
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) return null
    try {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    } catch {
        return null
    }
}

async function testAIConnection(config) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)

    try {
        if (config.provider === 'ollama') {
            const base = normalizeOllamaBaseUrl(config.ollama?.baseUrl)
            const tagsRes = await fetch(`${base}/api/tags`, { signal: controller.signal })
            if (!tagsRes.ok) {
                return { success: false, error: `Ollama 连接失败 (HTTP ${tagsRes.status})` }
            }
            const tagsData = await tagsRes.json()
            const models = (tagsData.models || []).map(m => m.name)
            return {
                success: true,
                models,
                message: models.length > 0
                    ? `已连接 Ollama，检测到 ${models.length} 个本地模型`
                    : '已连接 Ollama，但未检测到已拉取的模型'
            }
        }

        const apiKey = config.openai?.apiKey?.trim() || ''
        const base = normalizeOpenAIBaseUrl(config.openai?.baseUrl)
        const isLocal = /localhost|127\.0\.0\.1/i.test(base)
        if (!apiKey && !isLocal) {
            return { success: false, error: '请先填写 API Key' }
        }

        const reply = await callLLM(
            config,
            [{ role: 'user', content: 'Reply with OK only.' }],
            controller.signal
        )
        return {
            success: true,
            message: `连接成功 (${config.openai?.model || 'gpt-4o-mini'}): ${reply.slice(0, 40)}`
        }
    } catch (e) {
        return {
            success: false,
            error: e.name === 'AbortError' ? '连接超时 (15s)' : e.message
        }
    } finally {
        clearTimeout(timer)
    }
}

async function listOllamaModels(baseUrl) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
        const base = normalizeOllamaBaseUrl(baseUrl)
        const res = await fetch(`${base}/api/tags`, { signal: controller.signal })
        if (!res.ok) return { success: false, error: `HTTP ${res.status}`, models: [] }
        const data = await res.json()
        const models = (data.models || []).map(m => m.name)
        return { success: true, models }
    } catch (e) {
        return { success: false, error: e.message, models: [] }
    } finally {
        clearTimeout(timer)
    }
}

function buildSystemPrompt(lang) {
    const langInstruction = lang === 'en'
        ? 'Write summary, reason, and evidenceUsed in concise English.'
        : '请使用简明扼要的中文填写 summary、reason 和 evidenceUsed。'

    return `You are a cautious Windows disk cleanup investigator helping a user decide whether a "caution" large file or folder can be safely moved to the Recovery Zone (recoverable trash).

You will be given a JSON "Field Investigation Report" containing real local metadata gathered from the user's PC (timestamps, sibling files, project markers, archive entry list, installed software matches, running process matches).

Rules:
1. Be conservative with genuinely irreplaceable personal files (Documents, Pictures, Videos, personal backups, active projects, active Python .venv environments).
2. Be decisive when evidence clearly shows a file is redundant/obsolete (e.g., an installer/ISO/zip in Downloads that is old or whose software is already installed or already extracted next to it; duplicate/old model weights no longer tied to an active tool; orphaned environment).
3. If the current report is missing a critical directory check (for example, you want to see what is inside a sibling folder or parent folder), you may request ONE follow-up probe by returning ONLY:
{"needMoreInfo": true, "probeType": "list_dir", "targetPath": "C:\\\\exact\\\\path"}
4. Otherwise, return ONLY a valid JSON object (no markdown outside JSON) with this exact schema:
{
  "verdict": "clean" | "keep" | "unsure",
  "confidence": "high" | "medium" | "low",
  "summary": "short 6-18 word conclusion",
  "reason": "1-2 sentences citing specific evidence from the investigation report",
  "evidenceUsed": ["short fact 1", "short fact 2"]
}
${langInstruction}`
}

async function investigateSingleItem(item, config, systemContext, lang, abortSignal) {
    const evidence = await gatherLocalEvidence(item, systemContext)
    if (!evidence.exists) {
        return {
            verdict: 'unsure',
            confidence: 'low',
            summary: lang === 'en' ? 'Path no longer exists' : '文件或目录已不存在',
            reason: lang === 'en' ? 'Target path was not found during field check.' : '实地调查时未找到该路径，可能已被移动或删除。',
            evidenceUsed: []
        }
    }

    const messages = [
        { role: 'system', content: buildSystemPrompt(lang) },
        {
            role: 'user',
            content: `Field Investigation Report:\n${JSON.stringify(evidence, null, 2)}`
        }
    ]

    let rawReply = await callLLM(config, messages, abortSignal)
    let parsed = extractJsonObject(rawReply)

    // Optional single follow-up probe round if AI asks for more local info
    if (parsed && parsed.needMoreInfo && parsed.targetPath) {
        const probeResult = executeFollowUpProbe(parsed.probeType || 'list_dir', parsed.targetPath)
        messages.push({ role: 'assistant', content: rawReply })
        messages.push({
            role: 'user',
            content: `Follow-up Probe Result for ${parsed.targetPath}:\n${JSON.stringify(probeResult, null, 2)}\nNow return your final verdict JSON.`
        })
        rawReply = await callLLM(config, messages, abortSignal)
        parsed = extractJsonObject(rawReply)
    }

    if (!parsed || !['clean', 'keep', 'unsure'].includes(parsed.verdict)) {
        return {
            verdict: 'unsure',
            confidence: 'low',
            summary: lang === 'en' ? 'Manual check needed' : '需人工确认',
            reason: rawReply ? rawReply.slice(0, 140) : (lang === 'en' ? 'AI returned invalid format' : 'AI 返回格式无法解析'),
            evidenceUsed: []
        }
    }

    return {
        verdict: parsed.verdict,
        confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'medium',
        summary: String(parsed.summary || '').slice(0, 80),
        reason: String(parsed.reason || '').slice(0, 300),
        evidenceUsed: Array.isArray(parsed.evidenceUsed) ? parsed.evidenceUsed.slice(0, 4).map(String) : []
    }
}

module.exports = {
    loadAIConfig,
    saveAIConfig,
    testAIConnection,
    listOllamaModels,
    getSystemContext,
    investigateSingleItem
}
