export type OcrMode = 'text' | 'table' | 'formula'

export type OcrEngineId = 'windows-ocr' | 'ppocr-v4' | 'ppocr-v5' | 'byok-api'

export interface OcrWord {
  text: string
  x: number
  y: number
  w: number
  h: number
}

export interface OcrLine {
  text: string
  x: number
  y: number
  w: number
  h: number
  confidence?: number
  words?: OcrWord[]
}

export interface TableData {
  rows: string[][]
  markdown: string
  html: string
  tsv: string
}

export interface OcrResult {
  ok: boolean
  engine: OcrEngineId
  engineLabel: string
  mode: OcrMode
  text: string
  lines: OcrLine[]
  table?: TableData
  latex?: string
  elapsedMs: number
  note?: string
  error?: string
}

export interface DisplayHdrInfo {
  gdiName: string
  friendlyName: string
  hdrSupported: boolean
  hdrEnabled: boolean
  bitsPerChannel: number
  sdrWhiteRaw: number
  sdrWhiteNits: number
}

export interface OcrLanguageInfo {
  tag: string
  name: string
}

export interface HdrProbeResult {
  ok: boolean
  platform: string
  anyHdr: boolean
  displays: DisplayHdrInfo[]
  ocrLanguages: OcrLanguageInfo[]
  error?: string
}

export interface CaptureResult {
  ok: boolean
  cancelled?: boolean
  dataUrl?: string
  width?: number
  height?: number
  usedHdrToneMap?: boolean
  method?: string
  sdrWhiteNits?: number
  error?: string
}

export interface ModelFileDisplayInfo {
  key: string
  filename: string
  sizeLabel: string
  sizeBytes: number
  sourceLabel: string
  sha256: string
}

export interface DownloadableModelSpec {
  id: 'ppocr-v4' | 'ppocr-v5'
  name: string
  badge: string
  description: string
  totalSizeLabel: string
  totalSizeBytes: number
  files: ModelFileDisplayInfo[]
}

export interface ModelStatus {
  id: string
  installed: boolean
  totalBytes: number
  runtimeInstalled: boolean
}

export interface DownloadProgress {
  modelId: string
  fileKey: string
  fileName: string
  fileIndex: number
  fileCount: number
  loadedBytes: number
  totalBytes: number
  overallPercent: number
  status: 'downloading' | 'verifying' | 'done' | 'error'
  error?: string
}

export interface ByokConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export interface PluginSettings {
  engine: OcrEngineId
  hdrCaptureMode: 'auto' | 'always-dxgi' | 'utools-native'
  windowsOcrLang: string
  autoCopy: boolean
  keepSpaces: boolean
  byok: ByokConfig
}

export interface MingMouPreloadApi {
  platform: string
  appName: string
  probeSystem: () => Promise<HdrProbeResult>
  captureScreen: (mode: 'auto' | 'always-dxgi' | 'utools-native', fromHidden?: boolean) => Promise<CaptureResult>
  runWindowsOcr: (imageDataUrl: string, langTag?: string) => Promise<{
    ok: boolean
    language?: string
    text?: string
    lines?: OcrLine[]
    error?: string
  }>
  readImageAsDataUrl: (filePath: string) => string | null
  getClipboardImageDataUrl: () => string | null
  copyText: (text: string) => void
  copyHtmlTable: (html: string, plainText: string) => void
  saveXlsxFile: (bytes: Uint8Array, prefix?: string) => string | null
  savePngDataUrl: (dataUrl: string, prefix?: string) => string | null
  getModelsStatus: () => Record<string, ModelStatus>
  downloadModelPack: (
    modelId: 'ppocr-v4' | 'ppocr-v5',
    onProgress: (p: DownloadProgress) => void
  ) => Promise<{ ok: boolean; error?: string }>
  importLocalModelDir: (modelId: 'ppocr-v4' | 'ppocr-v5') => Promise<{ ok: boolean; cancelled?: boolean; error?: string }>
  deleteModelPack: (modelId: 'ppocr-v4' | 'ppocr-v5') => boolean
  readModelFileBytes: (modelId: 'ppocr-v4' | 'ppocr-v5', filename: 'det.onnx' | 'rec.onnx' | 'dict.txt') => Uint8Array | null
  readRuntimeWasmBytes: () => Uint8Array | null
  getModelStorageDir: () => string
  openModelStorageDir: () => void
  getByokApiKey: () => Promise<string>
  saveByokApiKey: (plainKey: string) => Promise<{ ok: boolean; encrypted?: boolean; error?: string }>
}

declare global {
  interface Window {
    mingmou?: MingMouPreloadApi
    utools?: {
      onPluginEnter: (cb: (action: { code: string; type: string; payload: unknown }) => void) => void
      onPluginOut: (cb: (isKill?: boolean) => void) => void
      hideMainWindow: (isRestorePreWindow?: boolean) => boolean
      showMainWindow: () => boolean
      screenCapture: (cb: (imgBase64: string) => void) => void
      copyText: (text: string) => boolean
      showNotification: (body: string) => void
      redirect: (label: string | string[], payload?: unknown) => boolean
      shellOpenExternal: (url: string) => void
      shellShowItemInFolder: (fullPath: string) => void
      showOpenDialog?: (options: {
        title?: string
        properties?: string[]
      }) => string[] | undefined
      getAppName: () => string
      getPath: (name: string) => string
      dbStorage: {
        getItem: (key: string) => unknown
        setItem: (key: string, value: unknown) => void
        removeItem: (key: string) => void
      }
      isDarkColors?: () => boolean
    }
    exports?: Record<string, unknown>
  }
}
