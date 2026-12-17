import katex from 'katex'
import type {
  DownloadProgress,
  HdrProbeResult,
  ModelStatus,
  OcrEngineId,
  OcrMode,
  OcrResult,
  PluginSettings
} from '../types'
import { BYOK_PRESETS, DOWNLOADABLE_MODELS, WASM_RUNTIME_INFO } from '../services/models'
import { getEngineLabel, recognizeImage } from '../services/ocrRouter'
import { disposeOnnxSessions, warmUpOnnxModel } from '../services/onnxOcr'
import { parseMarkdownTable } from '../services/tableBuilder'
import { generateXlsxBytes } from '../services/xlsxWriter'

const SETTINGS_KEY = 'mingmou_ocr_settings_v1'

const DEFAULT_SETTINGS: PluginSettings = {
  engine: 'windows-ocr',
  hdrCaptureMode: 'auto',
  windowsOcrLang: '',
  autoCopy: false,
  keepSpaces: true,
  byok: {
    baseUrl: '',
    apiKey: '',
    model: ''
  }
}

function loadSettings(): { settings: PluginSettings; legacyPlainApiKey: string } {
  try {
    const raw = window.utools?.dbStorage?.getItem?.(SETTINGS_KEY) ?? localStorage.getItem(SETTINGS_KEY)
    if (raw) {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
      const legacyKey = typeof parsed?.byok?.apiKey === 'string' ? parsed.byok.apiKey.trim() : ''
      return {
        legacyPlainApiKey: legacyKey,
        settings: {
          ...DEFAULT_SETTINGS,
          ...parsed,
          byok: {
            baseUrl: parsed?.byok?.baseUrl || '',
            apiKey: '', // Loaded asynchronously from local DPAPI secure storage only
            model: parsed?.byok?.model || ''
          }
        }
      }
    }
  } catch { }
  return { legacyPlainApiKey: '', settings: { ...DEFAULT_SETTINGS, byok: { ...DEFAULT_SETTINGS.byok } } }
}

function saveSettings(s: PluginSettings): void {
  // Never store API Key in uTools cloud-synced dbStorage or localStorage
  const safePayload = {
    engine: s.engine,
    hdrCaptureMode: s.hdrCaptureMode,
    windowsOcrLang: s.windowsOcrLang,
    autoCopy: s.autoCopy,
    keepSpaces: s.keepSpaces,
    byok: {
      baseUrl: s.byok.baseUrl,
      model: s.byok.model
    }
  }
  try {
    if (window.utools?.dbStorage) {
      window.utools.dbStorage.setItem(SETTINGS_KEY, JSON.stringify(safePayload))
    } else {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(safePayload))
    }
  } catch { }
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export class MingMouApp {
  private root: HTMLElement
  private settings: PluginSettings
  private probe: HdrProbeResult | null = null
  private modelStatuses: Record<string, ModelStatus> = {}

  private mode: OcrMode = 'text'
  private imageDataUrl: string | null = null
  private imageMeta: { width?: number; height?: number; usedHdrToneMap?: boolean; method?: string } = {}
  private loading = false
  private loadingHint = ''
  private result: OcrResult | null = null
  private editableText = ''
  private mergeLinesOn = false
  private unmergedText = ''
  private tableView: 'preview' | 'markdown' = 'preview'

  private modal: 'none' | 'models' | 'settings' = 'none'
  private pendingDownloadModel: 'ppocr-v4' | 'ppocr-v5' | null = null
  private downloadState: Record<string, DownloadProgress> = {}
  private toastMsg = ''
  private toastTimer: number | null = null

  constructor(root: HTMLElement) {
    this.root = root
    const loaded = loadSettings()
    this.settings = loaded.settings
    this.bindGlobalEvents()
    this.refreshModelStatuses()
    this.render()
    void this.initSecureKey(loaded.legacyPlainApiKey)
    void this.refreshProbe()
    this.prewarmSelectedEngine()
  }

  private async initSecureKey(legacyPlainApiKey: string): Promise<void> {
    if (!window.mingmou) return
    try {
      if (legacyPlainApiKey) {
        // Migrate any old plaintext key out of dbStorage into local DPAPI-encrypted storage
        await window.mingmou.saveByokApiKey(legacyPlainApiKey)
        this.settings.byok.apiKey = legacyPlainApiKey
        saveSettings(this.settings)
        return
      }
      const key = await window.mingmou.getByokApiKey()
      if (key) {
        this.settings.byok.apiKey = key
      }
    } catch { }
  }

  private prewarmSelectedEngine(): void {
    const eng = this.settings.engine
    if ((eng === 'ppocr-v4' || eng === 'ppocr-v5') && this.modelStatuses[eng]?.installed) {
      void warmUpOnnxModel(eng)
    }
  }

  private bindGlobalEvents(): void {
    window.addEventListener('paste', (e) => {
      if (this.modal !== 'none') return
      const active = document.activeElement
      if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) return
      const items = e.clipboardData?.items
      if (items) {
        for (const item of Array.from(items)) {
          if (item.type.startsWith('image/')) {
            const file = item.getAsFile()
            if (file) {
              this.loadBlobImage(file)
              e.preventDefault()
              return
            }
          }
        }
      }
      const clipUrl = window.mingmou?.getClipboardImageDataUrl()
      if (clipUrl) {
        e.preventDefault()
        void this.setImageAndRecognize(clipUrl, {})
      }
    })

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.modal !== 'none') {
        this.modal = 'none'
        this.render()
      }
    })
  }

  private async refreshProbe(): Promise<void> {
    if (!window.mingmou) return
    try {
      this.probe = await window.mingmou.probeSystem()
      if (this.probe.platform !== 'win32' && this.settings.engine === 'windows-ocr') {
        // Non-Windows platforms cannot run WinRT OCR
        const v4 = this.modelStatuses['ppocr-v4']?.installed
        if (v4) this.settings.engine = 'ppocr-v4'
      }
      this.render()
    } catch { }
  }

  private refreshModelStatuses(): void {
    if (!window.mingmou) return
    this.modelStatuses = window.mingmou.getModelsStatus()
  }

  private showToast(msg: string): void {
    this.toastMsg = msg
    if (this.toastTimer) window.clearTimeout(this.toastTimer)
    this.toastTimer = window.setTimeout(() => {
      this.toastMsg = ''
      this.render()
    }, 2200)
    this.render()
  }

  private loadBlobImage(blob: Blob): void {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        void this.setImageAndRecognize(reader.result, {})
      }
    }
    reader.readAsDataURL(blob)
  }

  public async handlePluginEnter(action: { code: string; type: string; payload: unknown }): Promise<void> {
    this.refreshModelStatuses()
    void this.refreshProbe()

    const { code, type, payload } = action
    let incomingDataUrl: string | null = null

    if (type === 'img' && typeof payload === 'string' && payload.startsWith('data:image')) {
      incomingDataUrl = payload
    } else if (type === 'files' && Array.isArray(payload) && payload.length > 0) {
      const first = payload[0] as { path?: string }
      if (first?.path) {
        incomingDataUrl = window.mingmou?.readImageAsDataUrl(first.path) || null
      }
    }

    if (code === 'ocr') {
      window.utools?.showMainWindow?.()
      if (incomingDataUrl) {
        await this.setImageAndRecognize(incomingDataUrl, {}, 'text')
      } else {
        this.render()
      }
      return
    }

    if (code === 'ocr-') {
      await this.triggerCaptureFlow('text', 'show', true)
      return
    }

    if (code === 'ocr-copy') {
      if (incomingDataUrl) {
        await this.setImageAndRecognize(incomingDataUrl, {}, 'text', 'copy')
      } else {
        await this.triggerCaptureFlow('text', 'copy', true)
      }
      return
    }

    if (code === 'ocr-translate') {
      if (incomingDataUrl) {
        await this.setImageAndRecognize(incomingDataUrl, {}, 'text', 'translate')
      } else {
        await this.triggerCaptureFlow('text', 'translate', true)
      }
      return
    }

    if (code === 'ocr-table') {
      if (incomingDataUrl) {
        window.utools?.showMainWindow?.()
        await this.setImageAndRecognize(incomingDataUrl, {}, 'table')
      } else {
        await this.triggerCaptureFlow('table', 'show', true)
      }
      return
    }

    if (code === 'ocr-formula') {
      if (incomingDataUrl) {
        window.utools?.showMainWindow?.()
        await this.setImageAndRecognize(incomingDataUrl, {}, 'formula')
      } else {
        await this.triggerCaptureFlow('formula', 'show', true)
      }
      return
    }
  }

  private async triggerCaptureFlow(
    targetMode: OcrMode,
    postAction: 'show' | 'copy' | 'translate',
    fromHidden = false
  ): Promise<void> {
    if (!window.mingmou) {
      this.showToast('当前不在 uTools 插件环境中')
      return
    }
    this.mode = targetMode
    // Warm ONNX model in parallel while the user drags the selection rectangle (0 ms extra wait!)
    this.prewarmSelectedEngine()
    const cap = await window.mingmou.captureScreen(this.settings.hdrCaptureMode, fromHidden)

    if (!cap.ok) {
      window.utools?.showMainWindow?.()
      this.showToast(cap.error || '截图失败')
      return
    }
    if (cap.cancelled || !cap.dataUrl) {
      if (postAction === 'show' && this.imageDataUrl) {
        window.utools?.showMainWindow?.()
      }
      return
    }

    if (postAction === 'show') {
      window.utools?.showMainWindow?.()
    }
    await this.setImageAndRecognize(
      cap.dataUrl,
      {
        width: cap.width,
        height: cap.height,
        usedHdrToneMap: cap.usedHdrToneMap,
        method: cap.method
      },
      targetMode,
      postAction
    )
  }

  private async setImageAndRecognize(
    dataUrl: string,
    meta: { width?: number; height?: number; usedHdrToneMap?: boolean; method?: string },
    targetMode?: OcrMode,
    postAction: 'show' | 'copy' | 'translate' = 'show'
  ): Promise<void> {
    if (targetMode) this.mode = targetMode
    this.imageDataUrl = dataUrl
    this.imageMeta = meta
    this.result = null
    this.loading = true
    this.loadingHint = `正在使用 ${getEngineLabel(this.settings.engine)} 识别...`
    this.render()

    const res = await recognizeImage(dataUrl, this.mode, this.settings)
    this.loading = false
    this.result = res
    this.mergeLinesOn = false
    this.unmergedText = ''
    this.editableText = res.ok ? (res.latex || res.text) : ''
    this.render()

    if (!res.ok) {
      window.utools?.showMainWindow?.()
      return
    }

    if (postAction === 'copy' || (this.settings.autoCopy && this.mode === 'text' && postAction === 'show')) {
      if (this.editableText) {
        window.mingmou?.copyText(this.editableText)
        if (postAction === 'copy') {
          window.utools?.showNotification?.(`明眸 OCR：已识别并复制 ${this.editableText.length} 个字符`)
          window.utools?.showMainWindow?.()
        } else {
          this.showToast('已自动复制到剪贴板')
        }
      } else if (postAction === 'copy') {
        window.utools?.showNotification?.('明眸 OCR：未识别到文字')
        window.utools?.showMainWindow?.()
      }
    } else if (postAction === 'translate') {
      if (this.editableText) {
        const ok = window.utools?.redirect?.(['聚合翻译', '翻译'], this.editableText)
        if (!ok) {
          window.mingmou?.copyText(this.editableText)
          window.utools?.showMainWindow?.()
          this.showToast('未找到翻译插件，已复制识别文本')
        }
      } else {
        window.utools?.showMainWindow?.()
        this.showToast('未识别到可翻译的文字')
      }
    }
  }

  private async startModelDownload(modelId: 'ppocr-v4' | 'ppocr-v5'): Promise<void> {
    const spec = DOWNLOADABLE_MODELS.find((m) => m.id === modelId)
    if (!spec || !window.mingmou) return

    this.pendingDownloadModel = null
    this.downloadState[modelId] = {
      modelId,
      fileKey: 'init',
      fileName: '准备下载...',
      fileIndex: 0,
      fileCount: spec.files.length,
      loadedBytes: 0,
      totalBytes: spec.totalSizeBytes,
      overallPercent: 1,
      status: 'downloading'
    }
    this.render()

    const res = await window.mingmou.downloadModelPack(modelId, (p) => {
      this.downloadState[modelId] = p
      this.render()
    })

    this.refreshModelStatuses()
    if (res.ok) {
      this.settings.engine = modelId
      saveSettings(this.settings)
      this.showToast(`${spec.name} SHA-256 校验通过并已切换为默认引擎`)
      if (this.imageDataUrl) {
        void this.setImageAndRecognize(this.imageDataUrl, this.imageMeta)
      }
    } else {
      this.showToast(`下载失败：${res.error || '请检查网络连接'}`)
    }
    this.render()
  }

  private async importLocalModel(modelId: 'ppocr-v4' | 'ppocr-v5'): Promise<void> {
    if (!window.mingmou) return
    const res = await window.mingmou.importLocalModelDir(modelId)
    if (res.cancelled) return
    this.refreshModelStatuses()
    if (res.ok) {
      this.pendingDownloadModel = null
      const st = this.modelStatuses[modelId]
      if (st?.installed) {
        this.settings.engine = modelId
        saveSettings(this.settings)
        this.showToast('本地模型导入成功并已启用')
      } else {
        this.showToast('已导入模型文件；如缺少 WASM 运行时，请确认下载或一并放入目录')
      }
    } else {
      this.showToast(res.error || '导入本地模型失败')
    }
    this.render()
  }

  private async removeModel(modelId: 'ppocr-v4' | 'ppocr-v5'): Promise<void> {
    if (!window.mingmou) return
    await disposeOnnxSessions()
    window.mingmou.deleteModelPack(modelId)
    delete this.downloadState[modelId]
    this.refreshModelStatuses()
    if (this.settings.engine === modelId) {
      this.settings.engine = 'windows-ocr'
      saveSettings(this.settings)
    }
    this.showToast('已删除本地模型文件')
    this.render()
  }

  private switchEngine(engine: OcrEngineId): void {
    this.settings.engine = engine
    saveSettings(this.settings)
    this.showToast(`已切换至 ${getEngineLabel(engine)}`)
    this.render()
    if (this.imageDataUrl) {
      void this.setImageAndRecognize(this.imageDataUrl, this.imageMeta)
    }
  }

  private exportFormulaPng(): void {
    const previewEl = this.root.querySelector('#formula-katex-host') as HTMLElement | null
    if (!previewEl || !window.mingmou) return
    const rect = previewEl.getBoundingClientRect()
    const w = Math.max(320, Math.ceil(rect.width + 48))
    const h = Math.max(120, Math.ceil(rect.height + 48))
    const scale = 2

    // Gather inline KaTeX styles for crisp standalone SVG foreignObject rendering
    let css = ''
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        for (const rule of Array.from(sheet.cssRules)) {
          if (rule.cssText.includes('katex')) css += rule.cssText + '\n'
        }
      } catch { }
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w * scale}" height="${h * scale}" viewBox="0 0 ${w} ${h}">
      <rect width="100%" height="100%" fill="#ffffff" rx="8"/>
      <foreignObject width="100%" height="100%">
        <div xmlns="http://www.w3.org/1999/xhtml" style="width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:center;color:#0f172a;font-size:22px;background:#ffffff;">
          <style>${css}</style>
          ${previewEl.innerHTML}
        </div>
      </foreignObject>
    </svg>`

    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = w * scale
      canvas.height = h * scale
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0)
      const pngUrl = canvas.toDataURL('image/png')
      const saved = window.mingmou?.savePngDataUrl(pngUrl, '明眸OCR_公式')
      this.showToast(saved ? '公式图片已保存到下载目录' : '导出失败')
    }
    img.onerror = () => this.showToast('公式渲染导出失败')
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  }

  private renderHdrPill(): string {
    if (!this.probe) {
      return `<span class="hdr-pill"><span class="hdr-dot"></span>检测中</span>`
    }
    if (this.probe.anyHdr) {
      const hdrMon = this.probe.displays.find((d) => d.hdrEnabled)
      const nits = hdrMon ? `${Math.round(hdrMon.sdrWhiteNits)} nits` : ''
      const activeFix = this.settings.hdrCaptureMode !== 'utools-native'
      return `<span class="hdr-pill ${activeFix ? 'hdr-active' : ''}" title="检测到 Windows HDR 已开启，将使用 DXGI FP16 + SDRWhiteLevel 自动校正，消除高光过曝">
        <span class="hdr-dot"></span>${activeFix ? `HDR ${nits}` : `HDR 未校正`}
      </span>`
    }
    return `<span class="hdr-pill" title="当前显示器为标准 SDR 模式"><span class="hdr-dot"></span>SDR</span>`
  }

  private shortEngineLabel(id: OcrEngineId): string {
    if (id === 'windows-ocr') return '系统内置 OCR'
    if (id === 'ppocr-v4') return 'PP-OCRv4'
    if (id === 'ppocr-v5') return 'PP-OCRv5'
    return this.settings.byok.model || '自定义 API'
  }

  private renderLeftPane(): string {
    if (!this.imageDataUrl) {
      const hasAnyOnnx = Boolean(this.modelStatuses['ppocr-v4']?.installed || this.modelStatuses['ppocr-v5']?.installed)
      return `
        <div class="pane pane-left">
          <div class="pane-header">
            <span class="pane-title">原图预览</span>
            <span class="pane-meta">支持截图 · 拖拽 · Ctrl+V</span>
          </div>
          <div class="pane-body">
            <div class="dropzone" id="dropzone">
              <div class="drop-icon">✦</div>
              <div class="drop-title">HDR 真彩截图 · 离线无限次</div>
              <div class="drop-sub">
                ${this.probe?.anyHdr
                  ? '已开启 <b>DXGI FP16 HDR 色彩校正</b>，截图瞬间不闪白，浅色文字清晰保留。'
                  : '点击截图、拖入图片，或按 Ctrl+V 直接粘贴剪贴板图片开始识别。'}
              </div>
              <div class="quick-grid">
                <button class="btn btn-primary btn-sm" data-action="capture-text">截图识字</button>
                <button class="btn btn-sm" data-action="capture-table">提表格</button>
                <button class="btn btn-sm" data-action="capture-formula">识公式</button>
              </div>
              ${!hasAnyOnnx ? `
                <div class="upgrade-banner">
                  <span>默认用系统内置 OCR（0 MB）。想要更高精度？</span>
                  <button class="btn btn-soft btn-sm" data-action="open-models">一键下载小模型 (~15MB)</button>
                </div>
              ` : ''}
            </div>
          </div>
          <div class="pane-footer">
            <div class="footer-group">
              <button class="btn btn-sm" data-action="paste-img">粘贴图片</button>
              <button class="btn btn-sm" data-action="pick-file">选择文件</button>
            </div>
            <span class="pane-meta">Ctrl+V</span>
          </div>
        </div>
      `
    }

    const metaParts: string[] = []
    if (this.imageMeta.width && this.imageMeta.height) {
      metaParts.push(`${this.imageMeta.width}×${this.imageMeta.height}`)
    }
    if (this.imageMeta.usedHdrToneMap) {
      metaParts.push('<span class="meta-ok">HDR 已校正</span>')
    }

    return `
      <div class="pane pane-left">
        <div class="pane-header">
          <span class="pane-title">原图预览</span>
          <span class="pane-meta">${metaParts.join(' · ')}</span>
        </div>
        <div class="pane-body">
          <div class="image-wrap" id="dropzone">
            <img src="${this.imageDataUrl}" alt="OCR 预览图" />
          </div>
        </div>
        <div class="pane-footer">
          <div class="footer-group">
            <button class="btn btn-sm" data-action="capture-current">重新截图</button>
            <button class="btn btn-sm" data-action="re-ocr">重新识别</button>
            <button class="btn btn-sm" data-action="pick-file">换图</button>
          </div>
          <button class="btn btn-sm btn-ghost" data-action="clear-img">清空</button>
        </div>
      </div>
    `
  }

  private renderRightPane(): string {
    const modeLabel = this.mode === 'text' ? '文字结果' : this.mode === 'table' ? '表格结果' : '公式 (LaTeX)'

    let metaHtml = ''
    if (this.result?.ok) {
      const charInfo = this.editableText ? ` · ${this.editableText.length} 字` : ''
      metaHtml = `${esc(this.shortEngineLabel(this.result.engine))} · ${this.result.elapsedMs}ms${charInfo}`
    }

    let leftFooter = ''
    let rightFooter = ''
    if (this.result?.ok) {
      if (this.mode === 'text') {
        leftFooter = `
          <button class="toggle-switch ${this.mergeLinesOn ? 'on' : ''}" role="switch" aria-checked="${this.mergeLinesOn}" data-action="merge-lines" title="${this.mergeLinesOn ? '点击关闭并还原原始换行' : '点击合并多余换行'}">
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
            <span>合并换行</span>
          </button>
          <button class="btn btn-sm" data-action="translate">前往翻译</button>
        `
        rightFooter = `<button class="btn btn-sm btn-primary" data-action="copy-text">复制文字</button>`
      } else if (this.mode === 'table') {
        leftFooter = `
          <button class="btn btn-sm" data-action="toggle-table-view">${this.tableView === 'preview' ? 'MD 源码' : '表格视图'}</button>
          <button class="btn btn-sm" data-action="copy-table-html">复制表格</button>
          <button class="btn btn-sm" data-action="copy-text">复制 MD</button>
        `
        rightFooter = `<button class="btn btn-sm btn-primary" data-action="export-xlsx">导出 Excel</button>`
      } else {
        leftFooter = `
          <button class="btn btn-sm" data-action="copy-latex-block">复制 $$...$$</button>
          <button class="btn btn-sm" data-action="export-formula-png">保存图片</button>
        `
        rightFooter = `<button class="btn btn-sm btn-primary" data-action="copy-text">复制 LaTeX</button>`
      }
    }

    let bodyHtml = ''
    if (this.loading) {
      bodyHtml = `
        <div class="loading-box">
          <div class="spinner"></div>
          <div>${esc(this.loadingHint)}</div>
        </div>
      `
    } else if (this.result && !this.result.ok) {
      bodyHtml = `<div class="error-box"><b>识别失败</b><br/>${esc(this.result.error || '未知错误')}</div>`
    } else if (!this.result) {
      bodyHtml = `
        <div class="loading-box" style="opacity:0.65">
          <div>识别结果将在此处显示</div>
          <div style="font-size:11.5px">本地离线运行 · 无每日次数限制</div>
        </div>
      `
    } else {
      const noteBar = this.result.note
        ? `<div class="note-bar"><span>${esc(this.result.note)}</span><button class="btn btn-sm" data-action="open-settings">配置 API</button></div>`
        : ''

      if (this.mode === 'text') {
        bodyHtml = `${noteBar}<textarea class="result-textarea" id="result-editor" placeholder="未识别到文字">${esc(this.editableText)}</textarea>`
      } else if (this.mode === 'table') {
        const tableData = this.result.table || parseMarkdownTable(this.editableText)
        if (this.tableView === 'preview' && tableData.rows.length > 0) {
          bodyHtml = `${noteBar}<div class="table-wrap">${tableData.html}</div>`
        } else {
          bodyHtml = `${noteBar}<textarea class="result-textarea mono" id="result-editor">${esc(this.editableText)}</textarea>`
        }
      } else {
        let rendered = ''
        try {
          rendered = this.editableText
            ? katex.renderToString(this.editableText, { displayMode: true, throwOnError: false })
            : '<span style="color:var(--text-muted);font-size:13px">输入或识别 LaTeX 公式后实时预览</span>'
        } catch {
          rendered = `<code>${esc(this.editableText)}</code>`
        }
        bodyHtml = `
          ${noteBar}
          <div class="formula-wrap">
            <div class="formula-render" id="formula-katex-host">${rendered}</div>
            <textarea class="result-textarea mono" id="result-editor" placeholder="LaTeX 源码（可直接编辑，上方实时渲染）">${esc(this.editableText)}</textarea>
          </div>
        `
      }
    }

    return `
      <div class="pane pane-right">
        <div class="pane-header">
          <span class="pane-title">${modeLabel}</span>
          <span class="pane-meta" id="result-meta">${metaHtml}</span>
        </div>
        <div class="pane-body">${bodyHtml}</div>
        ${this.result?.ok ? `
          <div class="pane-footer">
            <div class="footer-group">${leftFooter}</div>
            <div class="footer-group">${rightFooter}</div>
          </div>
        ` : ''}
      </div>
    `
  }

  private renderDownloadConfirmPanel(): string {
    if (!this.pendingDownloadModel) return ''
    const spec = DOWNLOADABLE_MODELS.find((m) => m.id === this.pendingDownloadModel)
    if (!spec) return ''
    const st = this.modelStatuses[spec.id]
    const needRuntime = !st?.runtimeInstalled
    const filesToShow = needRuntime ? [WASM_RUNTIME_INFO, ...spec.files] : spec.files

    return `
      <div class="confirm-box">
        <div style="font-weight:700;font-size:13px">确认下载：${esc(spec.name)}</div>
        <div style="font-size:11.5px;color:var(--text-muted);line-height:1.5">
          所有文件均从固定公开镜像下载，并在落盘前严格校验下方 <b>SHA-256</b> 哈希值。本插件绝不静默下载；你也可以点击「导入本地模型」或继续仅使用系统内置 0 流量离线 OCR。
        </div>
        ${filesToShow.map((f) => `
          <div class="confirm-file">
            <div style="display:flex;justify-content:space-between;gap:8px">
              <b>${esc(f.filename)}</b>
              <span>${esc(f.sizeLabel)}</span>
            </div>
            <div style="color:var(--text-muted)">来源：${esc(f.sourceLabel)}</div>
            <div class="hash-mono">SHA-256: ${esc(f.sha256)}</div>
          </div>
        `).join('')}
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
          <button class="btn btn-sm" data-action="cancel-download-confirm">取消</button>
          <button class="btn btn-sm" data-action="import-local-model" data-model="${spec.id}">导入本地已有模型</button>
          <button class="btn btn-sm btn-primary" data-action="confirm-download-model" data-model="${spec.id}">确认下载并校验</button>
        </div>
      </div>
    `
  }

  private renderModelsModal(): string {
    const isWin = window.mingmou?.platform === 'win32'
    const storageDir = window.mingmou?.getModelStorageDir() || ''

    const dlCards = DOWNLOADABLE_MODELS.map((m) => {
      const st = this.modelStatuses[m.id]
      const dl = this.downloadState[m.id]
      const isDownloading = dl?.status === 'downloading' || dl?.status === 'verifying'
      const isActive = this.settings.engine === m.id

      let actionBtn = ''
      if (isDownloading) {
        actionBtn = `<button class="btn btn-sm" disabled>${dl.status === 'verifying' ? '校验中...' : `下载中 ${dl.overallPercent}%`}</button>`
      } else if (st?.installed) {
        actionBtn = `
          <div style="display:flex;gap:6px">
            ${isActive
              ? `<span class="tag ok" style="padding:4px 10px">当前使用中</span>`
              : `<button class="btn btn-sm btn-primary" data-action="use-engine" data-engine="${m.id}">设为默认</button>`}
            <button class="btn btn-sm btn-danger" data-action="delete-model" data-model="${m.id}">删除</button>
          </div>
        `
      } else {
        actionBtn = `
          <div style="display:flex;gap:6px">
            <button class="btn btn-sm" data-action="import-local-model" data-model="${m.id}" title="选择包含 det.onnx、rec.onnx、dict.txt 的本地目录">本地导入</button>
            <button class="btn btn-sm btn-primary" data-action="request-download-model" data-model="${m.id}">下载 (${m.totalSizeLabel})</button>
          </div>
        `
      }

      const progressHtml = isDownloading
        ? `
          <div style="display:flex;flex-direction:column;gap:4px">
            <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--text-muted)">
              <span>${dl.status === 'verifying' ? `正在校验 SHA-256：${esc(dl.fileName)}` : `正在下载 ${esc(dl.fileName)} (${dl.fileIndex}/${dl.fileCount})`}</span>
              <span>${dl.overallPercent}%</span>
            </div>
            <div class="progress-track"><div class="progress-fill" style="width:${dl.overallPercent}%"></div></div>
          </div>
        `
        : dl?.status === 'error'
          ? `<div style="font-size:11.5px;color:var(--danger)">下载出错：${esc(dl.error || '')}</div>`
          : ''

      return `
        <div class="model-card ${isActive ? 'active-card' : ''}">
          <div class="model-card-head">
            <div class="model-name">
              ${esc(m.name)}
              <span class="tag">${esc(m.badge)}</span>
              ${st?.installed ? `<span class="tag ok">已就绪</span>` : ''}
            </div>
            ${actionBtn}
          </div>
          <div class="model-desc">${esc(m.description)}</div>
          ${progressHtml}
        </div>
      `
    }).join('')

    return `
      <div class="modal-backdrop" data-action="close-modal-bg">
        <div class="modal">
          <div class="modal-header">
            <span>识别引擎与离线小模型管理</span>
            <button class="btn btn-icon" data-action="close-modal">✕</button>
          </div>
          <div class="modal-body">
            ${this.renderDownloadConfirmPanel()}

            <div class="model-card ${this.settings.engine === 'windows-ocr' ? 'active-card' : ''}">
              <div class="model-card-head">
                <div class="model-name">
                  Windows 系统内置 OCR
                  <span class="tag ok">0 MB · 零流量开箱即用</span>
                </div>
                ${this.settings.engine === 'windows-ocr'
                  ? `<span class="tag ok" style="padding:4px 10px">当前使用中</span>`
                  : `<button class="btn btn-sm btn-primary" ${isWin ? '' : 'disabled'} data-action="use-engine" data-engine="windows-ocr">设为默认</button>`}
              </div>
              <div class="model-desc">
                直接调用 Windows 原生离线 OCR 引擎，完全离线、无需下载、零流量消耗；日常网页/文档/聊天文字极速识别、无限次。
              </div>
            </div>

            ${dlCards}

            <div class="model-card ${this.settings.engine === 'byok-api' ? 'active-card' : ''}">
              <div class="model-card-head">
                <div class="model-name">
                  自定义视觉 API（BYOK）
                  <span class="tag">可选 · 表格 / 公式最强</span>
                </div>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-sm" data-action="open-settings">配置 API</button>
                  ${this.settings.byok.baseUrl && this.settings.byok.model
                    ? (this.settings.engine === 'byok-api'
                        ? `<span class="tag ok" style="padding:4px 10px">当前使用中</span>`
                        : `<button class="btn btn-sm btn-primary" data-action="use-engine" data-engine="byok-api">设为默认</button>`)
                    : ''}
                </div>
              </div>
              <div class="model-desc">
                支持填入任意兼容 OpenAI Vision 的接口（智谱 / 通义千问 / OpenAI 或本地 Ollama）。<b>注意：使用第三方云端接口时，截图将发送至所选服务。</b>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <span style="font-size:11px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(storageDir)}">
              本地存储：${esc(storageDir)}
            </span>
            <button class="btn btn-sm" data-action="open-model-dir">打开目录</button>
          </div>
        </div>
      </div>
    `
  }

  private renderSettingsModal(): string {
    const displaysText = this.probe?.displays?.length
      ? this.probe.displays
          .map((d) => `${d.friendlyName || d.gdiName} (${d.hdrEnabled ? `HDR 开启 · SDR白电平 ${Math.round(d.sdrWhiteNits)} nits` : 'SDR'})`)
          .join(' / ')
      : '未检测到显示器信息'

    const langOpts = [
      `<option value="" ${this.settings.windowsOcrLang === '' ? 'selected' : ''}>自动优先简体中文</option>`,
      ...(this.probe?.ocrLanguages || []).map(
        (l) => `<option value="${esc(l.tag)}" ${this.settings.windowsOcrLang === l.tag ? 'selected' : ''}>${esc(l.name)} (${esc(l.tag)})</option>`
      )
    ].join('')

    return `
      <div class="modal-backdrop" data-action="close-modal-bg">
        <div class="modal">
          <div class="modal-header">
            <span>设置 · HDR 抓屏与自定义视觉 API</span>
            <button class="btn btn-icon" data-action="close-modal">✕</button>
          </div>
          <div class="modal-body">
            <div class="form-row">
              <label>当前显示器状态</label>
              <div style="font-size:12px;color:var(--text-muted);padding:6px 10px;background:var(--bg);border:1px solid var(--border);border-radius:7px">
                ${esc(displaysText)}
              </div>
            </div>

            <div class="form-row">
              <label for="cfg-hdr-mode">Windows 截图色彩校正策略</label>
              <select id="cfg-hdr-mode">
                <option value="auto" ${this.settings.hdrCaptureMode === 'auto' ? 'selected' : ''}>自动检测（HDR 开启时自动启用 DXGI FP16 校正，推荐）</option>
                <option value="always-dxgi" ${this.settings.hdrCaptureMode === 'always-dxgi' ? 'selected' : ''}>始终使用 DXGI 抓屏（HDR / SDR 均用自研选区）</option>
                <option value="utools-native" ${this.settings.hdrCaptureMode === 'utools-native' ? 'selected' : ''}>uTools 原生截图（仅用于对比测试）</option>
              </select>
            </div>

            <div class="form-row">
              <label for="cfg-win-lang">Windows 系统内置 OCR 语言</label>
              <select id="cfg-win-lang">${langOpts}</select>
            </div>

            <div class="form-row" style="flex-direction:row;align-items:center;gap:8px">
              <input type="checkbox" id="cfg-auto-copy" ${this.settings.autoCopy ? 'checked' : ''} />
              <label for="cfg-auto-copy" style="cursor:pointer">普通文字识别完成后自动复制到剪贴板</label>
            </div>

            <hr style="border:none;border-top:1px solid var(--border);margin:4px 0" />

            <div class="form-row">
              <label>自定义视觉 API（可选 · 兼容 OpenAI Vision，适合复杂表格 / LaTeX 公式）</label>
              <div class="privacy-box">
                <b>隐私与数据发送说明：</b>启用云端视觉 API（如智谱 / 通义千问 / OpenAI）或跳转翻译时，会把对应截图或识别文本发送到你所选的服务商（本地 Ollama 与系统/PP-OCR 离线引擎除外）。API Key 会经 Windows DPAPI 系统加密后仅保存在本机，不会写入同步数据库。
              </div>
              <div class="preset-row">
                ${BYOK_PRESETS.map((p, idx) => `<button class="btn btn-sm" data-action="apply-preset" data-preset="${idx}">${esc(p.name)}</button>`).join('')}
              </div>
            </div>

            <div class="form-row">
              <label for="cfg-api-url">Base URL</label>
              <input id="cfg-api-url" type="text" value="${esc(this.settings.byok.baseUrl)}" placeholder="例如 https://open.bigmodel.cn/api/paas/v4" />
            </div>

            <div class="form-row">
              <label for="cfg-api-key">API Key（系统加密仅存本机；本地 Ollama 可留空）</label>
              <input id="cfg-api-key" type="password" value="${esc(this.settings.byok.apiKey)}" placeholder="sk-..." />
            </div>

            <div class="form-row">
              <label for="cfg-api-model">视觉模型名称</label>
              <input id="cfg-api-model" type="text" value="${esc(this.settings.byok.model)}" placeholder="例如 glm-4v-flash / qwen-vl-plus / gpt-4o-mini" />
            </div>
          </div>
          <div class="modal-footer">
            <span style="font-size:11.5px;color:var(--text-muted)">常规偏好随 uTools 同步；API Key 仅加密存本机</span>
            <div style="display:flex;gap:8px">
              <button class="btn" data-action="close-modal">取消</button>
              <button class="btn btn-primary" data-action="save-settings">保存设置</button>
            </div>
          </div>
        </div>
      </div>
    `
  }

  private render(): void {
    const shortEngine = this.shortEngineLabel(this.settings.engine)

    this.root.innerHTML = `
      <div class="shell">
        <header class="topbar">
          <div class="topbar-left">
            <div class="mode-tabs">
              <button class="mode-tab ${this.mode === 'text' ? 'active' : ''}" data-action="set-mode" data-mode="text">提取文字</button>
              <button class="mode-tab ${this.mode === 'table' ? 'active' : ''}" data-action="set-mode" data-mode="table">提取表格</button>
              <button class="mode-tab ${this.mode === 'formula' ? 'active' : ''}" data-action="set-mode" data-mode="formula">提取公式</button>
            </div>
            ${this.renderHdrPill()}
          </div>

          <div class="topbar-right">
            <button class="btn btn-soft" data-action="open-models" title="点击切换或一键下载高精度离线小模型">⚡ ${esc(shortEngine)}</button>
            <button class="btn btn-primary" data-action="capture-current">截图识别</button>
            <button class="btn btn-icon" data-action="open-settings" title="设置">⚙</button>
          </div>
        </header>

        <main class="workspace">
          ${this.renderLeftPane()}
          ${this.renderRightPane()}
        </main>

        <input type="file" id="hidden-file-input" accept="image/*" style="display:none" />
        ${this.modal === 'models' ? this.renderModelsModal() : ''}
        ${this.modal === 'settings' ? this.renderSettingsModal() : ''}
        ${this.toastMsg ? `<div class="toast">${esc(this.toastMsg)}</div>` : ''}
      </div>
    `

    this.bindDomEvents()
  }

  private bindDomEvents(): void {
    this.root.querySelectorAll<HTMLElement>('[data-action]').forEach((el) => {
      el.addEventListener('click', (e) => {
        const action = el.dataset.action
        if (action === 'close-modal-bg') {
          if (e.target === el) {
            this.modal = 'none'
            this.render()
          }
          return
        }
        e.stopPropagation()

        switch (action) {
          case 'set-mode': {
            const nextMode = el.dataset.mode as OcrMode
            if (nextMode && nextMode !== this.mode) {
              this.mode = nextMode
              this.render()
              if (this.imageDataUrl) {
                void this.setImageAndRecognize(this.imageDataUrl, this.imageMeta, nextMode)
              }
            }
            break
          }
          case 'capture-current':
            void this.triggerCaptureFlow(this.mode, 'show')
            break
          case 'capture-text':
            void this.triggerCaptureFlow('text', 'show')
            break
          case 'capture-table':
            void this.triggerCaptureFlow('table', 'show')
            break
          case 'capture-formula':
            void this.triggerCaptureFlow('formula', 'show')
            break
          case 'paste-img': {
            const clip = window.mingmou?.getClipboardImageDataUrl()
            if (clip) void this.setImageAndRecognize(clip, {})
            else this.showToast('剪贴板中没有图片')
            break
          }
          case 'pick-file': {
            const input = this.root.querySelector<HTMLInputElement>('#hidden-file-input')
            input?.click()
            break
          }
          case 're-ocr':
            if (this.imageDataUrl) void this.setImageAndRecognize(this.imageDataUrl, this.imageMeta)
            break
          case 'clear-img':
            this.imageDataUrl = null
            this.result = null
            this.editableText = ''
            this.mergeLinesOn = false
            this.unmergedText = ''
            this.render()
            break
          case 'copy-text':
            window.mingmou?.copyText(this.editableText)
            this.showToast('已复制到剪贴板')
            break
          case 'copy-latex-block':
            window.mingmou?.copyText(`$$\n${this.editableText}\n$$`)
            this.showToast('已复制 LaTeX 公式块')
            break
          case 'merge-lines':
            if (!this.mergeLinesOn) {
              this.unmergedText = this.editableText
              this.editableText = this.editableText
                .replace(/([^\n])\n([^\n])/g, (_, a: string, b: string) => {
                  const cjk = /[\u4e00-\u9fff]$/.test(a) && /^[\u4e00-\u9fff]/.test(b)
                  return a + (cjk ? '' : ' ') + b
                })
              this.mergeLinesOn = true
              this.showToast('已合并换行（再点一次可还原）')
            } else {
              this.editableText = this.unmergedText
              this.mergeLinesOn = false
              this.showToast('已还原原始换行')
            }
            break
          case 'translate': {
            if (!this.editableText) break
            const ok = window.utools?.redirect?.(['聚合翻译', '翻译'], this.editableText)
            if (!ok) {
              window.mingmou?.copyText(this.editableText)
              this.showToast('未检测到翻译插件，已复制文字')
            }
            break
          }
          case 'toggle-table-view':
            this.tableView = this.tableView === 'preview' ? 'markdown' : 'preview'
            this.render()
            break
          case 'copy-table-html': {
            const table = this.result?.table || parseMarkdownTable(this.editableText)
            window.mingmou?.copyHtmlTable(table.html, table.tsv)
            this.showToast('已复制表格（可直接粘贴到 Excel / Word / 飞书）')
            break
          }
          case 'export-xlsx': {
            const table = this.result?.table || parseMarkdownTable(this.editableText)
            if (!table.rows.length) {
              this.showToast('当前没有可导出的表格数据')
              break
            }
            const bytes = generateXlsxBytes(table.rows)
            const saved = window.mingmou?.saveXlsxFile(bytes, '明眸OCR_表格')
            this.showToast(saved ? 'Excel 文件已保存到下载目录' : '导出失败')
            break
          }
          case 'export-formula-png':
            this.exportFormulaPng()
            break
          case 'open-models':
            this.refreshModelStatuses()
            this.pendingDownloadModel = null
            this.modal = 'models'
            this.render()
            break
          case 'open-settings':
            this.modal = 'settings'
            this.render()
            break
          case 'close-modal':
            this.modal = 'none'
            this.pendingDownloadModel = null
            this.render()
            break
          case 'use-engine': {
            const eng = el.dataset.engine as OcrEngineId
            if (eng) this.switchEngine(eng)
            break
          }
          case 'request-download-model': {
            const id = el.dataset.model as 'ppocr-v4' | 'ppocr-v5'
            if (id) {
              this.pendingDownloadModel = id
              this.render()
            }
            break
          }
          case 'cancel-download-confirm':
            this.pendingDownloadModel = null
            this.render()
            break
          case 'confirm-download-model': {
            const id = el.dataset.model as 'ppocr-v4' | 'ppocr-v5'
            if (id) void this.startModelDownload(id)
            break
          }
          case 'import-local-model': {
            const id = el.dataset.model as 'ppocr-v4' | 'ppocr-v5'
            if (id) void this.importLocalModel(id)
            break
          }
          case 'delete-model': {
            const id = el.dataset.model as 'ppocr-v4' | 'ppocr-v5'
            if (id) void this.removeModel(id)
            break
          }
          case 'open-model-dir':
            window.mingmou?.openModelStorageDir()
            break
          case 'apply-preset': {
            const idx = Number(el.dataset.preset)
            const preset = BYOK_PRESETS[idx]
            if (preset) {
              const urlEl = this.root.querySelector<HTMLInputElement>('#cfg-api-url')
              const modelEl = this.root.querySelector<HTMLInputElement>('#cfg-api-model')
              if (urlEl) urlEl.value = preset.baseUrl
              if (modelEl) modelEl.value = preset.model
            }
            break
          }
          case 'save-settings': {
            const hdrSel = this.root.querySelector<HTMLSelectElement>('#cfg-hdr-mode')
            const langSel = this.root.querySelector<HTMLSelectElement>('#cfg-win-lang')
            const autoCopyEl = this.root.querySelector<HTMLInputElement>('#cfg-auto-copy')
            const urlEl = this.root.querySelector<HTMLInputElement>('#cfg-api-url')
            const keyEl = this.root.querySelector<HTMLInputElement>('#cfg-api-key')
            const modelEl = this.root.querySelector<HTMLInputElement>('#cfg-api-model')
            const nextKey = keyEl?.value.trim() || ''

            this.settings = {
              ...this.settings,
              hdrCaptureMode: (hdrSel?.value as PluginSettings['hdrCaptureMode']) || 'auto',
              windowsOcrLang: langSel?.value || '',
              autoCopy: Boolean(autoCopyEl?.checked),
              byok: {
                baseUrl: urlEl?.value.trim() || '',
                apiKey: nextKey,
                model: modelEl?.value.trim() || ''
              }
            }
            saveSettings(this.settings)
            void window.mingmou?.saveByokApiKey(nextKey).then((res) => {
              this.modal = 'none'
              if (res && !res.ok) {
                this.showToast(`API Key 保存失败：${res.error || ''}`)
              } else {
                this.showToast(nextKey && res?.encrypted ? '设置已保存（API Key 已 DPAPI 加密存本机）' : '设置已保存')
              }
            })
            break
          }
        }
      })
    })

    // File input
    const fileInput = this.root.querySelector<HTMLInputElement>('#hidden-file-input')
    fileInput?.addEventListener('change', () => {
      const f = fileInput.files?.[0]
      if (f) this.loadBlobImage(f)
    })

    // Drag & drop
    const dz = this.root.querySelector<HTMLElement>('#dropzone')
    if (dz) {
      dz.addEventListener('dragover', (e) => {
        e.preventDefault()
        dz.classList.add('dragover')
      })
      dz.addEventListener('dragleave', () => dz.classList.remove('dragover'))
      dz.addEventListener('drop', (e) => {
        e.preventDefault()
        dz.classList.remove('dragover')
        const f = e.dataTransfer?.files?.[0]
        if (f && f.type.startsWith('image/')) {
          this.loadBlobImage(f)
        }
      })
    }

    // Live editable result textarea (updates KaTeX formula preview & char counter live!)
    const editor = this.root.querySelector<HTMLTextAreaElement>('#result-editor')
    editor?.addEventListener('input', () => {
      this.editableText = editor.value
      const metaEl = this.root.querySelector<HTMLElement>('#result-meta')
      if (metaEl && this.result?.ok) {
        metaEl.textContent = `${this.shortEngineLabel(this.result.engine)} · ${this.result.elapsedMs}ms · ${this.editableText.length} 字`
      }
      if (this.mode === 'formula') {
        const host = this.root.querySelector<HTMLElement>('#formula-katex-host')
        if (host) {
          try {
            host.innerHTML = this.editableText
              ? katex.renderToString(this.editableText, { displayMode: true, throwOnError: false })
              : ''
          } catch { }
        }
      }
    })
  }
}
