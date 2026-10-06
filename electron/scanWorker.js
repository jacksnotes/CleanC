const { parentPort } = require('worker_threads')
const fs = require('fs')
const path = require('path')
const os = require('os')

// 环境变量展开
function expandEnvVars(pathStr) {
    if (!pathStr) return pathStr
    const envMap = {
        '%TEMP%': process.env.TEMP || path.join(os.homedir(), 'AppData', 'Local', 'Temp'),
        '%TMP%': process.env.TMP || process.env.TEMP,
        '%LOCALAPPDATA%': process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        '%APPDATA%': process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
        '%USERPROFILE%': process.env.USERPROFILE || os.homedir()
    }
    let result = pathStr
    for (const [key, value] of Object.entries(envMap)) {
        result = result.replace(new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), value)
    }
    return result.replace(/%([^%]+)%/g, (_, k) => process.env[k] || '')
}

// 跳过的受保护/极慢系统目录与深层开发隐藏环境目录
const SKIP_DIRS = new Set([
    '$recycle.bin',
    'system volume information',
    '$winreagent',
    'recovery',
    'config.msi',
    'winsxs',
    'servicing'
])

// 限制深度的目录大小统计，防止几十万碎文件卡死
function getDirSize(dirPath, maxDepth = 6, currentDepth = 0) {
    if (currentDepth > maxDepth) return 0
    let size = 0

    try {
        const baseName = path.basename(dirPath).toLowerCase()
        if (SKIP_DIRS.has(baseName)) return 0
        if (currentDepth > 1 && baseName.startsWith('.')) return 0 // 深层隐藏文件夹跳过

        const entries = fs.readdirSync(dirPath, { withFileTypes: true })
        for (const entry of entries) {
            const fullPath = path.join(dirPath, entry.name)
            try {
                if (entry.isFile()) {
                    size += fs.statSync(fullPath).size
                } else if (entry.isDirectory()) {
                    if (entry.name.startsWith('$')) continue
                    size += getDirSize(fullPath, maxDepth, currentDepth + 1)
                }
            } catch (e) { }
        }
    } catch (e) { }
    return size
}

// 扫描 C 盘目录结构 (Treemap)
function scanCDrive() {
    const dirs = [
        { path: 'C:\\Users', name: 'Users', default: 50e9 },
        { path: 'C:\\Program Files', name: 'Program Files', default: 20e9 },
        { path: 'C:\\Program Files (x86)', name: 'Program Files (x86)', default: 15e9 },
        { path: 'C:\\ProgramData', name: 'ProgramData', default: 5e9 },
        { path: 'C:\\Windows', name: 'Windows', default: 25e9 }
    ]

    const results = []

    for (let i = 0; i < dirs.length; i++) {
        const d = dirs[i]
        if (!fs.existsSync(d.path)) continue

        parentPort?.postMessage({
            type: 'scan-c-drive-progress',
            data: {
                current: d.name,
                progress: Math.floor((i / dirs.length) * 100)
            }
        })

        try {
            const entries = fs.readdirSync(d.path, { withFileTypes: true }).filter(e => e.isDirectory())
            let total = 0
            const children = []

            // 对 Windows 目录控制统计深度，避免在 WinSxS/System32 里打转耗费几十分钟
            const isWindowsDir = d.name === 'Windows'
            const depthLimit = isWindowsDir ? 2 : 12

            const subDirs = []
            for (const sub of entries) {
                try {
                    const subLower = sub.name.toLowerCase()
                    if (subLower.startsWith('$') || SKIP_DIRS.has(subLower)) continue
                    subDirs.push({ name: sub.name, path: path.join(d.path, sub.name) })
                } catch (e) { }
            }

            // 针对 C:\Users 目录，优先展示常见用户关键文件夹 (Downloads, Desktop, Documents 等)
            if (d.name === 'Users') {
                for (const sub of subDirs) {
                    try {
                        const userDirs = fs.readdirSync(sub.path, { withFileTypes: true }).filter(e => e.isDirectory())
                        for (const ud of userDirs) {
                            if (['Downloads', 'Desktop', 'Documents', 'Videos', 'Music', 'Pictures'].includes(ud.name)) {
                                const udPath = path.join(sub.path, ud.name)
                                const udSize = getDirSize(udPath, 4)
                                if (udSize > 50 * 1024 * 1024) {
                                    children.push({
                                        name: `${sub.name}/${ud.name}`,
                                        value: udSize,
                                        path: udPath
                                    })
                                    total += udSize
                                }
                            }
                        }
                    } catch (e) { }
                }
            } else {
                const targetSubs = subDirs.slice(0, 8)

                for (const sub of targetSubs) {
                    try {
                        const size = getDirSize(sub.path, depthLimit)
                        if (size > 10 * 1024 * 1024) {
                            children.push({
                                name: sub.name,
                                value: size,
                                path: sub.path
                            })
                            total += size
                        }
                    } catch (e) { }
                }
            }

            children.sort((a, b) => b.value - a.value)
            results.push({
                name: d.name,
                value: total > 0 ? total : d.default,
                path: d.path,
                children: children
            })
        } catch (e) { }
    }

    results.sort((a, b) => b.value - a.value)
    return results
}

// 监听主线程派发的任务
parentPort?.on('message', (msg) => {
    const { id, type, payload } = msg

    try {
        if (type === 'get-dir-size') {
            const p = expandEnvVars(payload.path)
            if (!fs.existsSync(p)) {
                parentPort?.postMessage({ id, success: true, result: 0 })
                return
            }
            const size = getDirSize(p, 15)
            parentPort?.postMessage({ id, success: true, result: size })
        } else if (type === 'scan-c-drive') {
            const results = scanCDrive()
            parentPort?.postMessage({ id, success: true, result: results })
        } else {
            parentPort?.postMessage({ id, success: false, error: 'Unknown task type' })
        }
    } catch (err) {
        parentPort?.postMessage({ id, success: false, error: err.message })
    }
})
