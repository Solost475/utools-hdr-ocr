'use strict'

/**
 * 明眸 OCR - uTools 预加载脚本（明文可读、零第三方 npm 依赖）
 *
 * 暴露给渲染层的最小受限接口（window.mingmou）：
 * 1. Windows HDR 色彩校正抓屏 & 系统原生 OCR：首次运行时通过 Windows 系统自带
 *    .NET Framework csc.exe 将随包明文源码 native/HdrOcrHelper.cs 编译到本地
 *    userData 缓存目录，不随包分发任何预编译可执行二进制文件。
 * 2. 可选离线 ONNX 模型与纯 WASM 二进制：仅在用户于界面确认后，从下方硬编码
 *    固定白名单地址下载并严格校验 SHA-256；支持从用户手动选择的本地目录导入。
 * 3. BYOK 自定义 API Key：通过 Windows DPAPI（CurrentUser）加密后仅存本机。
 * 4. 剪贴板读写与下载目录保存：仅由用户主动操作触发，无任何后台轮询。
 */

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { spawn, execFileSync } = require('node:child_process')
const { clipboard } = require('electron')

// ==================== 固定系统路径与白名单常量 ====================

const CSC_EXE_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
const FX_DIR = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319'
const WINMD_DIR = 'C:\\Windows\\System32\\WinMetadata'
const HELPER_SOURCE_PATH = path.join(__dirname, 'native', 'HdrOcrHelper.cs')

const ALLOWED_HELPER_CMDS = new Set([
  'probe',
  'capture',
  'ocr',
  'dpapi-protect',
  'dpapi-unprotect',
  'quit'
])

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp'])
const MAX_IMAGE_FILE_BYTES = 30 * 1024 * 1024
const ALLOWED_MODEL_FILES = new Set(['det.onnx', 'rec.onnx', 'dict.txt'])
const RUNTIME_WASM_FILENAME = 'ort-wasm-simd-threaded.wasm'

// 固定模型与纯 WASM 下载白名单（含精确 SHA-256，前端不可篡改 URL 或校验值）
const MS_BASE = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master'
const HF_RAPID = 'https://hf-mirror.com/SWHL/RapidOCR/resolve/main'

const RUNTIME_WASM_SPEC = {
  key: 'ort-wasm',
  filename: RUNTIME_WASM_FILENAME,
  sizeBytes: 12666427,
  sha256: '06b3f98e5aa2fffec1e3ac57a48bf1073828c6624e14d210750bc596c2e35d65',
  urls: [
    'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort-wasm-simd-threaded.wasm'
  ]
}

const FIXED_MODEL_CATALOG = {
  'ppocr-v4': [
    {
      key: 'det',
      filename: 'det.onnx',
      sizeBytes: 4745517,
      sha256: 'd2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9',
      urls: [
        `${MS_BASE}/onnx/PP-OCRv4/det/ch_PP-OCRv4_det_mobile.onnx`,
        `${HF_RAPID}/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx`
      ]
    },
    {
      key: 'rec',
      filename: 'rec.onnx',
      sizeBytes: 10857958,
      sha256: '48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b',
      urls: [
        `${MS_BASE}/onnx/PP-OCRv4/rec/ch_PP-OCRv4_rec_mobile.onnx`,
        `${HF_RAPID}/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx`
      ]
    },
    {
      key: 'dict',
      filename: 'dict.txt',
      sizeBytes: 26249,
      sha256: '28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7',
      urls: [
        `${MS_BASE}/paddle/PP-OCRv4/rec/ch_PP-OCRv4_rec_mobile/ppocr_keys_v1.txt`
      ]
    }
  ],
  'ppocr-v5': [
    {
      key: 'det',
      filename: 'det.onnx',
      sizeBytes: 4819576,
      sha256: '4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae',
      urls: [
        `${MS_BASE}/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx`
      ]
    },
    {
      key: 'rec',
      filename: 'rec.onnx',
      sizeBytes: 16631306,
      sha256: '5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5',
      urls: [
        `${MS_BASE}/onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile.onnx`
      ]
    },
    {
      key: 'dict',
      filename: 'dict.txt',
      sizeBytes: 74012,
      sha256: 'd1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b',
      urls: [
        `${MS_BASE}/paddle/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile/ppocrv5_dict.txt`
      ]
    }
  ]
}

// ==================== 目录与基础工具函数 ====================

function getUtoolsApi() {
  if (typeof window !== 'undefined' && window.utools) return window.utools
  if (typeof globalThis !== 'undefined' && globalThis.utools) return globalThis.utools
  return null
}

function getBaseStorageDir() {
  try {
    const u = getUtoolsApi()
    const userData = u && typeof u.getPath === 'function' ? u.getPath('userData') : ''
    if (userData) return path.join(userData, 'mingmou-ocr')
  } catch { }
  return path.join(os.homedir(), '.mingmou-ocr')
}

function getRuntimeDir() {
  return path.join(getBaseStorageDir(), 'runtime')
}

function getModelDir(modelId) {
  if (!Object.prototype.hasOwnProperty.call(FIXED_MODEL_CATALOG, modelId)) {
    throw new Error('不允许的模型 ID')
  }
  return path.join(getBaseStorageDir(), 'models', modelId)
}

function getSecretFilePath() {
  return path.join(getBaseStorageDir(), 'byok.secret')
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true })
  }
}

function isFileValid(filePath, minBytes) {
  const threshold = typeof minBytes === 'number' ? minBytes : 16
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).size >= threshold
  } catch {
    return false
  }
}

function sanitizeFilePrefix(prefix, fallback) {
  const raw = typeof prefix === 'string' ? prefix.trim() : ''
  const cleaned = raw.replace(/[^A-Za-z0-9_\u4e00-\u9fff-]/g, '').slice(0, 32)
  return cleaned || fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ==================== 本地编译明文 C# 源码（Windows） ====================

let cachedHelperExePath = null
let lastCompileError = ''

/**
 * 在 Windows 首次使用时，调用系统自带 csc.exe 将包内明文源码 native/HdrOcrHelper.cs
 * 编译到 userData/mingmou-ocr/bin/ 并按源码 SHA-256 缓存复用（仅耗时 ~400ms 一次）。
 */
function ensureCompiledHelperExe() {
  if (process.platform !== 'win32') return null
  if (cachedHelperExePath && fs.existsSync(cachedHelperExePath)) {
    return cachedHelperExePath
  }

  try {
    if (!fs.existsSync(CSC_EXE_PATH)) {
      lastCompileError = '未找到 Windows 系统 .NET Framework 编译器 csc.exe'
      return null
    }
    const sourceBuffer = fs.readFileSync(HELPER_SOURCE_PATH)
    const sourceHash = crypto.createHash('sha256').update(sourceBuffer).digest('hex').slice(0, 12)

    const binDir = path.join(getBaseStorageDir(), 'bin')
    ensureDir(binDir)
    const targetExe = path.join(binDir, `hdr-ocr-helper-${sourceHash}.exe`)

    if (fs.existsSync(targetExe)) {
      cachedHelperExePath = targetExe
      return cachedHelperExePath
    }

    // 清理旧版本缓存的 exe
    for (const name of fs.readdirSync(binDir)) {
      if (name.startsWith('hdr-ocr-helper-') && name.endsWith('.exe')) {
        try { fs.unlinkSync(path.join(binDir, name)) } catch { }
      }
    }

    const tempCs = path.join(binDir, `HdrOcrHelper-${sourceHash}.cs`)
    const tempOutExe = path.join(binDir, `hdr-ocr-helper-${sourceHash}.tmp.exe`)
    fs.writeFileSync(tempCs, sourceBuffer)

    const cscArgs = [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/unsafe',
      `/out:${tempOutExe}`,
      `/reference:${FX_DIR}\\System.dll`,
      `/reference:${FX_DIR}\\System.Core.dll`,
      `/reference:${FX_DIR}\\System.Drawing.dll`,
      `/reference:${FX_DIR}\\System.Security.dll`,
      `/reference:${FX_DIR}\\System.Windows.Forms.dll`,
      `/reference:${FX_DIR}\\System.Runtime.dll`,
      `/reference:${FX_DIR}\\System.Runtime.WindowsRuntime.dll`,
      `/reference:${FX_DIR}\\System.Runtime.InteropServices.WindowsRuntime.dll`,
      `/reference:${WINMD_DIR}\\Windows.Foundation.winmd`,
      `/reference:${WINMD_DIR}\\Windows.Globalization.winmd`,
      `/reference:${WINMD_DIR}\\Windows.Graphics.winmd`,
      `/reference:${WINMD_DIR}\\Windows.Media.winmd`,
      `/reference:${WINMD_DIR}\\Windows.Storage.winmd`,
      tempCs
    ]

    try {
      execFileSync(CSC_EXE_PATH, cscArgs, {
        windowsHide: true,
        timeout: 30000,
        encoding: 'utf8'
      })
      if (!fs.existsSync(tempOutExe)) {
        lastCompileError = '本地编译 HdrOcrHelper.cs 未生成产物'
        return null
      }
      fs.renameSync(tempOutExe, targetExe)
      cachedHelperExePath = targetExe
      lastCompileError = ''
      return cachedHelperExePath
    } finally {
      try { if (fs.existsSync(tempCs)) fs.unlinkSync(tempCs) } catch { }
      try { if (fs.existsSync(tempOutExe)) fs.unlinkSync(tempOutExe) } catch { }
    }
  } catch (err) {
    lastCompileError = err instanceof Error ? err.message : String(err)
    return null
  }
}

// ==================== 常驻轻量辅助进程管理（低延迟抓屏 / OCR / DPAPI） ====================

class HelperDaemon {
  constructor() {
    this.proc = null
    this.readyPromise = null
    this.stdoutBuf = ''
    this.pendingLine = null
    this.queue = Promise.resolve()
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise
    }
    const helperPath = ensureCompiledHelperExe()
    if (!helperPath) return Promise.resolve(false)

    this.stdoutBuf = ''
    this.pendingLine = null

    const child = spawn(helperPath, ['serve'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.proc = child

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk
      let nl = this.stdoutBuf.indexOf('\n')
      while (nl >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim()
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
        if (line && this.pendingLine) {
          const fn = this.pendingLine
          this.pendingLine = null
          fn(line)
        }
        nl = this.stdoutBuf.indexOf('\n')
      }
    })

    const cleanup = () => {
      if (this.proc === child) {
        this.proc = null
        this.readyPromise = null
      }
      if (this.pendingLine) {
        const fn = this.pendingLine
        this.pendingLine = null
        fn('{"ok":false,"error":"辅助进程已退出"}')
      }
    }
    child.on('exit', cleanup)
    child.on('error', cleanup)

    this.readyPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingLine) {
          this.pendingLine = null
          resolve(false)
        }
      }, 6000)
      this.pendingLine = () => {
        clearTimeout(timer)
        resolve(true)
      }
    })
    return this.readyPromise
  }

  request(args, timeoutMs) {
    const cmd = Array.isArray(args) && args.length > 0 ? String(args[0]) : ''
    if (!ALLOWED_HELPER_CMDS.has(cmd)) {
      return Promise.resolve({ ok: false, error: '禁止的辅助命令' })
    }
    const sanitizedArgs = args.map((a) => String(a).replace(/[\r\n\t]/g, ''))
    const limit = typeof timeoutMs === 'number' ? timeoutMs : 120000

    const task = this.queue.then(() => this.execLocked(sanitizedArgs, limit))
    this.queue = task.catch(() => { })
    return task
  }

  async execLocked(args, timeoutMs) {
    if (process.platform !== 'win32') {
      return { ok: false, error: '仅 Windows 支持本地 HDR 辅助进程' }
    }
    const ok = await this.ensureStarted()
    if (!ok || !this.proc || !this.proc.stdin.writable) {
      return { ok: false, error: lastCompileError || '无法初始化本地 HDR 辅助程序' }
    }

    return new Promise((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          this.pendingLine = null
          this.dispose()
          resolve({ ok: false, error: '辅助进程操作超时' })
        }
      }, timeoutMs)

      this.pendingLine = (line) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          resolve(JSON.parse(line))
        } catch {
          resolve({ ok: false, error: '辅助程序返回了无效的 JSON 响应' })
        }
      }

      try {
        this.proc.stdin.write(args.join('\t') + '\n')
      } catch (err) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.pendingLine = null
          resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      }
    })
  }

  dispose() {
    if (this.proc) {
      try { this.proc.stdin.write('quit\n') } catch { }
      try { this.proc.kill() } catch { }
      this.proc = null
      this.readyPromise = null
    }
  }
}

const daemon = new HelperDaemon()
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => daemon.dispose())
}

// ==================== 探测、抓屏与 Windows 原生 OCR ====================

let cachedProbe = null

async function probeSystem(force) {
  if (process.platform !== 'win32') {
    return { ok: true, platform: process.platform, anyHdr: false, displays: [], ocrLanguages: [] }
  }
  if (!force && cachedProbe && Date.now() - cachedProbe.ts < 30000) {
    return cachedProbe.data
  }
  const res = await daemon.request(['probe'], 15000)
  const merged = {
    ok: Boolean(res.ok),
    platform: process.platform,
    anyHdr: Boolean(res.anyHdr),
    displays: Array.isArray(res.displays) ? res.displays : [],
    ocrLanguages: Array.isArray(res.ocrLanguages) ? res.ocrLanguages : [],
    error: typeof res.error === 'string' ? res.error : undefined
  }
  cachedProbe = { ts: Date.now(), data: merged }
  return merged
}

function captureViaUtoolsNative() {
  return new Promise((resolve) => {
    const u = getUtoolsApi()
    if (!u || typeof u.screenCapture !== 'function') {
      resolve({ ok: false, error: '当前环境不支持 utools.screenCapture' })
      return
    }
    u.screenCapture((dataUrl) => {
      if (!dataUrl) {
        resolve({ ok: true, cancelled: true })
      } else {
        resolve({
          ok: true,
          cancelled: false,
          dataUrl,
          usedHdrToneMap: false,
          method: 'utools-native'
        })
      }
    })
  })
}

async function captureScreen(mode, fromHidden) {
  const validMode = mode === 'always-dxgi' || mode === 'utools-native' ? mode : 'auto'
  if (process.platform !== 'win32' || validMode === 'utools-native') {
    return captureViaUtoolsNative()
  }

  let useDxgi = validMode === 'always-dxgi'
  if (validMode === 'auto') {
    const info = await probeSystem(false)
    useDxgi = Boolean(info.anyHdr)
  }

  if (!useDxgi) {
    return captureViaUtoolsNative()
  }

  if (!fromHidden) {
    const u = getUtoolsApi()
    try { if (u && typeof u.hideMainWindow === 'function') u.hideMainWindow(false) } catch { }
    await sleep(45)
  }

  const rand = crypto.randomBytes(4).toString('hex')
  const tmpPng = path.join(os.tmpdir(), `mingmou_cap_${Date.now()}_${rand}.png`)
  try {
    const res = await daemon.request(['capture', tmpPng], 300000)
    if (!res.ok) {
      return { ok: false, error: String(res.error || 'DXGI 截图失败') }
    }
    if (res.cancelled) {
      return { ok: true, cancelled: true }
    }
    if (!fs.existsSync(tmpPng)) {
      return { ok: false, error: '未生成截图文件' }
    }
    const b64 = fs.readFileSync(tmpPng).toString('base64')
    return {
      ok: true,
      cancelled: false,
      dataUrl: `data:image/png;base64,${b64}`,
      width: res.width,
      height: res.height,
      usedHdrToneMap: Boolean(res.usedHdrToneMap),
      method: res.method,
      sdrWhiteNits: res.sdrWhiteNits
    }
  } finally {
    try { if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng) } catch { }
  }
}

async function runWindowsOcr(imageDataUrl, langTag) {
  if (typeof imageDataUrl !== 'string') {
    return { ok: false, error: '无效的图片输入' }
  }
  const m = imageDataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/)
  if (!m) {
    return { ok: false, error: '无效的图片数据格式' }
  }
  const safeLang = typeof langTag === 'string' && /^[A-Za-z0-9-]{0,20}$/.test(langTag) ? langTag : ''
  const ext = m[1].toLowerCase().includes('jpeg') ? 'jpg' : 'png'
  const rand = crypto.randomBytes(4).toString('hex')
  const tmpFile = path.join(os.tmpdir(), `mingmou_ocr_${Date.now()}_${rand}.${ext}`)

  try {
    fs.writeFileSync(tmpFile, Buffer.from(m[2], 'base64'))
    const args = safeLang ? ['ocr', tmpFile, safeLang] : ['ocr', tmpFile]
    return await daemon.request(args, 30000)
  } finally {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile) } catch { }
  }
}

// ==================== API Key 系统安全存储（Windows DPAPI，仅存本机） ====================

async function saveByokApiKey(plainKey) {
  const key = typeof plainKey === 'string' ? plainKey.trim() : ''
  const secretPath = getSecretFilePath()
  if (!key) {
    try { if (fs.existsSync(secretPath)) fs.unlinkSync(secretPath) } catch { }
    return { ok: true, encrypted: false }
  }

  ensureDir(path.dirname(secretPath))
  if (process.platform === 'win32') {
    const b64Plain = Buffer.from(key, 'utf8').toString('base64')
    const res = await daemon.request(['dpapi-protect', b64Plain], 15000)
    if (res.ok && typeof res.data === 'string') {
      fs.writeFileSync(secretPath, `dpapi:${res.data}`, { encoding: 'utf8', mode: 0o600 })
      return { ok: true, encrypted: true }
    }
    return { ok: false, encrypted: false, error: res.error || 'DPAPI 加密失败' }
  }

  // 非 Windows 平台仅写入用户私密目录（0600 权限，不写入同步数据库）
  fs.writeFileSync(secretPath, `local:${Buffer.from(key, 'utf8').toString('base64')}`, {
    encoding: 'utf8',
    mode: 0o600
  })
  return { ok: true, encrypted: false }
}

async function getByokApiKey() {
  const secretPath = getSecretFilePath()
  if (!fs.existsSync(secretPath)) return ''
  try {
    const raw = fs.readFileSync(secretPath, 'utf8').trim()
    if (raw.startsWith('dpapi:') && process.platform === 'win32') {
      const res = await daemon.request(['dpapi-unprotect', raw.slice(6)], 15000)
      if (res.ok && typeof res.data === 'string') {
        return Buffer.from(res.data, 'base64').toString('utf8')
      }
      return ''
    }
    if (raw.startsWith('local:')) {
      return Buffer.from(raw.slice(6), 'base64').toString('utf8')
    }
    return ''
  } catch {
    return ''
  }
}

// ==================== 严格校验的图片读取、剪贴板与导出 ====================

function hasValidImageMagic(buf) {
  if (!buf || buf.length < 12) return false
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  // BMP: 42 4D
  if (buf[0] === 0x42 && buf[1] === 0x4d) return true
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return true
  }
  return false
}

function readImageAsDataUrl(filePath) {
  try {
    if (typeof filePath !== 'string' || !filePath) return null
    const resolved = path.resolve(filePath)
    const ext = path.extname(resolved).toLowerCase()
    if (!ALLOWED_IMAGE_EXTS.has(ext)) return null
    if (!fs.existsSync(resolved)) return null

    const stat = fs.statSync(resolved)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_FILE_BYTES) return null

    const buf = fs.readFileSync(resolved)
    if (!hasValidImageMagic(buf)) return null

    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.bmp'
            ? 'image/bmp'
            : 'image/png'
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

function getClipboardImageDataUrl() {
  try {
    const img = clipboard.readImage()
    if (!img || img.isEmpty()) return null
    return img.toDataURL()
  } catch {
    return null
  }
}

function getDownloadsDir() {
  try {
    const u = getUtoolsApi()
    const d = u && typeof u.getPath === 'function' ? u.getPath('downloads') : ''
    if (d) return d
  } catch { }
  return path.join(os.homedir(), 'Downloads')
}

function showInFolder(filePath) {
  try {
    const u = getUtoolsApi()
    if (u && typeof u.shellShowItemInFolder === 'function') {
      u.shellShowItemInFolder(filePath)
    }
  } catch { }
}

// ==================== 固定白名单模型下载（带 SHA-256 严格校验）与本地导入 ====================

function getModelsStatus() {
  const rtPath = path.join(getRuntimeDir(), RUNTIME_WASM_FILENAME)
  const runtimeInstalled = isFileValid(rtPath, 1024 * 1024)
  const result = {}

  for (const modelId of Object.keys(FIXED_MODEL_CATALOG)) {
    const mDir = getModelDir(modelId)
    const files = FIXED_MODEL_CATALOG[modelId]
    let totalBytes = 0
    let allOk = true

    for (const f of files) {
      const fp = path.join(mDir, f.filename)
      if (isFileValid(fp, 16)) {
        totalBytes += fs.statSync(fp).size
      } else {
        allOk = false
      }
    }
    result[modelId] = {
      id: modelId,
      installed: allOk && runtimeInstalled,
      totalBytes,
      runtimeInstalled
    }
  }
  return result
}

async function downloadAndVerifyFile(spec, destPath, onChunk, onVerifying) {
  ensureDir(path.dirname(destPath))
  const partPath = destPath + '.part'
  let lastErr = '下载失败'

  for (const url of spec.urls) {
    try {
      const resp = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'MingMou-OCR/1.0' }
      })
      if (!resp.ok || !resp.body) {
        lastErr = `HTTP ${resp.status}`
        continue
      }

      const contentLen = Number(resp.headers.get('content-length') || 0)
      const total = contentLen > 0 ? contentLen : spec.sizeBytes
      const reader = resp.body.getReader()
      const hasher = crypto.createHash('sha256')
      const ws = fs.createWriteStream(partPath)
      let loaded = 0

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            const buf = Buffer.from(value)
            hasher.update(buf)
            ws.write(buf)
            loaded += buf.byteLength
            onChunk(loaded, Math.max(total, loaded))
          }
        }
      } finally {
        await new Promise((resolve, reject) => {
          ws.on('finish', resolve)
          ws.on('error', reject)
          ws.end()
        })
      }

      if (onVerifying) onVerifying()
      const actualHash = hasher.digest('hex').toLowerCase()
      if (actualHash !== spec.sha256.toLowerCase()) {
        try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath) } catch { }
        lastErr = `SHA-256 校验失败（期望 ${spec.sha256.slice(0, 12)}...，实际 ${actualHash.slice(0, 12)}...）`
        continue
      }

      fs.renameSync(partPath, destPath)
      return
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath) } catch { }
    }
  }

  throw new Error(lastErr)
}

async function downloadModelPack(modelId, onProgress) {
  if (!Object.prototype.hasOwnProperty.call(FIXED_MODEL_CATALOG, modelId)) {
    return { ok: false, error: '不支持的模型包标识' }
  }
  const emit = typeof onProgress === 'function' ? onProgress : () => { }
  const rtDest = path.join(getRuntimeDir(), RUNTIME_WASM_FILENAME)
  const mDir = getModelDir(modelId)

  const tasks = []
  if (!isFileValid(rtDest, 1024 * 1024)) {
    tasks.push({ spec: RUNTIME_WASM_SPEC, dest: rtDest })
  }
  for (const mf of FIXED_MODEL_CATALOG[modelId]) {
    const dest = path.join(mDir, mf.filename)
    if (!isFileValid(dest, 16)) {
      tasks.push({ spec: mf, dest })
    }
  }

  if (tasks.length === 0) {
    emit({
      modelId,
      fileKey: 'done',
      fileName: '全部文件已就绪',
      fileIndex: 1,
      fileCount: 1,
      loadedBytes: 1,
      totalBytes: 1,
      overallPercent: 100,
      status: 'done'
    })
    return { ok: true }
  }

  const grandTotal = tasks.reduce((sum, t) => sum + Math.max(1, t.spec.sizeBytes), 0)
  let completedBefore = 0

  try {
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]
      await downloadAndVerifyFile(
        task.spec,
        task.dest,
        (loaded, total) => {
          const clamped = Math.min(loaded, task.spec.sizeBytes)
          const pct = Math.min(99, Math.round(((completedBefore + clamped) / grandTotal) * 100))
          emit({
            modelId,
            fileKey: task.spec.key,
            fileName: task.spec.filename,
            fileIndex: i + 1,
            fileCount: tasks.length,
            loadedBytes: loaded,
            totalBytes: total,
            overallPercent: pct,
            status: 'downloading'
          })
        },
        () => {
          emit({
            modelId,
            fileKey: task.spec.key,
            fileName: task.spec.filename,
            fileIndex: i + 1,
            fileCount: tasks.length,
            loadedBytes: task.spec.sizeBytes,
            totalBytes: task.spec.sizeBytes,
            overallPercent: Math.min(99, Math.round(((completedBefore + task.spec.sizeBytes) / grandTotal) * 100)),
            status: 'verifying'
          })
        }
      )
      completedBefore += Math.max(1, task.spec.sizeBytes)
    }

    emit({
      modelId,
      fileKey: 'done',
      fileName: '下载并校验完成',
      fileIndex: tasks.length,
      fileCount: tasks.length,
      loadedBytes: grandTotal,
      totalBytes: grandTotal,
      overallPercent: 100,
      status: 'done'
    })
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    emit({
      modelId,
      fileKey: 'error',
      fileName: '',
      fileIndex: 0,
      fileCount: tasks.length,
      loadedBytes: 0,
      totalBytes: grandTotal,
      overallPercent: 0,
      status: 'error',
      error: msg
    })
    return { ok: false, error: msg }
  }
}

async function importLocalModelDir(modelId) {
  if (!Object.prototype.hasOwnProperty.call(FIXED_MODEL_CATALOG, modelId)) {
    return { ok: false, error: '不支持的模型包标识' }
  }
  const u = getUtoolsApi()
  if (!u || typeof u.showOpenDialog !== 'function') {
    return { ok: false, error: '当前环境不支持目录选择对话框' }
  }

  const picked = u.showOpenDialog({
    title: '选择包含 det.onnx、rec.onnx、dict.txt 的本地模型目录',
    properties: ['openDirectory']
  })
  if (!Array.isArray(picked) || picked.length === 0 || !picked[0]) {
    return { ok: true, cancelled: true }
  }

  const srcDir = path.resolve(picked[0])
  const mDir = getModelDir(modelId)
  ensureDir(mDir)

  // 仅允许复制白名单内的 3 个模型文件（及可选的纯 WASM 运行时）
  const missing = []
  for (const filename of ALLOWED_MODEL_FILES) {
    const fp = path.join(srcDir, filename)
    if (!isFileValid(fp, 16)) missing.push(filename)
  }
  if (missing.length > 0) {
    return { ok: false, error: `所选目录缺少必需文件：${missing.join('、')}` }
  }

  for (const filename of ALLOWED_MODEL_FILES) {
    fs.copyFileSync(path.join(srcDir, filename), path.join(mDir, filename))
  }

  const localWasm = path.join(srcDir, RUNTIME_WASM_FILENAME)
  if (isFileValid(localWasm, 1024 * 1024)) {
    const rtDir = getRuntimeDir()
    ensureDir(rtDir)
    fs.copyFileSync(localWasm, path.join(rtDir, RUNTIME_WASM_FILENAME))
  }

  return { ok: true, cancelled: false }
}

function deleteModelPack(modelId) {
  try {
    const dir = getModelDir(modelId)
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    return true
  } catch {
    return false
  }
}

function readModelFileBytes(modelId, filename) {
  try {
    if (!ALLOWED_MODEL_FILES.has(filename)) return null
    const fp = path.join(getModelDir(modelId), filename)
    if (!fs.existsSync(fp)) return null
    return new Uint8Array(fs.readFileSync(fp))
  } catch {
    return null
  }
}

function readRuntimeWasmBytes() {
  try {
    const fp = path.join(getRuntimeDir(), RUNTIME_WASM_FILENAME)
    if (!fs.existsSync(fp)) return null
    return new Uint8Array(fs.readFileSync(fp))
  } catch {
    return null
  }
}

// ==================== 暴露给渲染层的受限桥接对象 ====================

const utoolsRef = getUtoolsApi()

window.mingmou = {
  platform: process.platform,
  appName: utoolsRef && typeof utoolsRef.getAppName === 'function' ? utoolsRef.getAppName() : 'uTools',
  probeSystem: () => probeSystem(false),
  captureScreen,
  runWindowsOcr,
  readImageAsDataUrl,
  getClipboardImageDataUrl,
  copyText: (text) => {
    clipboard.writeText(typeof text === 'string' ? text : '')
  },
  copyHtmlTable: (html, plainText) => {
    clipboard.write({
      html: typeof html === 'string' ? html : '',
      text: typeof plainText === 'string' ? plainText : ''
    })
  },
  saveXlsxFile: (bytes, prefix) => {
    try {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return null
      const safePrefix = sanitizeFilePrefix(prefix, 'OCR_表格')
      const outPath = path.join(getDownloadsDir(), `${safePrefix}_${Date.now()}.xlsx`)
      fs.writeFileSync(outPath, Buffer.from(bytes))
      showInFolder(outPath)
      return outPath
    } catch {
      return null
    }
  },
  savePngDataUrl: (dataUrl, prefix) => {
    try {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return null
      const safePrefix = sanitizeFilePrefix(prefix, 'OCR_公式')
      const outPath = path.join(getDownloadsDir(), `${safePrefix}_${Date.now()}.png`)
      const b64 = dataUrl.slice('data:image/png;base64,'.length)
      fs.writeFileSync(outPath, Buffer.from(b64, 'base64'))
      showInFolder(outPath)
      return outPath
    } catch {
      return null
    }
  },
  getModelsStatus,
  downloadModelPack,
  importLocalModelDir,
  deleteModelPack,
  readModelFileBytes,
  readRuntimeWasmBytes,
  getModelStorageDir: () => getBaseStorageDir(),
  openModelStorageDir: () => {
    const dir = getBaseStorageDir()
    ensureDir(dir)
    showInFolder(dir)
  },
  getByokApiKey,
  saveByokApiKey
}

// uTools AI Agent 工具入口（对应 plugin.json tools.ocr_extract_content）
window.exports = {
  ocr_extract_content: async (args) => {
    const imgPath = args && typeof args.imagePath === 'string' ? args.imagePath : ''
    const extractType = args && typeof args.extractType === 'string' ? args.extractType : 'text'
    const dataUrl = readImageAsDataUrl(imgPath)
    if (!dataUrl) {
      throw new Error('无法读取有效的图片文件（仅支持 png/jpg/bmp/webp）')
    }
    const res = await runWindowsOcr(dataUrl, '')
    if (!res.ok) {
      throw new Error(String(res.error || 'OCR 识别失败'))
    }
    return {
      type: extractType,
      content: String(res.text || '')
    }
  }
}
