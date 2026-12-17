import type { OcrEngineId, OcrLine, OcrMode, OcrResult, PluginSettings } from '../types'
import { runOnnxOcr } from './onnxOcr'
import { parseMarkdownTable, reconstructTableFromOcrLines } from './tableBuilder'
import { cleanLatexOutput, runByokVisionOcr } from './byokApi'

const ENGINE_LABELS: Record<OcrEngineId, string> = {
  'windows-ocr': 'Windows 系统内置 OCR',
  'ppocr-v4': 'PP-OCRv4 Mobile (本地离线)',
  'ppocr-v5': 'PP-OCRv5 Mobile (本地离线)',
  'byok-api': '自定义视觉 API'
}

export function getEngineLabel(id: OcrEngineId): string {
  return ENGINE_LABELS[id] || id
}

function heuristicTextToLatex(text: string): string {
  // Light cleanup so offline OCR math snippets render decently in KaTeX
  return cleanLatexOutput(
    text
      .replace(/\s*\n\s*/g, ' \\\\ ')
      .replace(/×/g, '\\times ')
      .replace(/÷/g, '\\div ')
      .replace(/≤/g, '\\le ')
      .replace(/≥/g, '\\ge ')
      .replace(/≠/g, '\\ne ')
      .replace(/≈/g, '\\approx ')
      .replace(/±/g, '\\pm ')
      .replace(/∞/g, '\\infty ')
      .replace(/∑/g, '\\sum ')
      .replace(/∫/g, '\\int ')
      .replace(/√/g, '\\sqrt')
      .replace(/π/g, '\\pi ')
      .replace(/α/g, '\\alpha ')
      .replace(/β/g, '\\beta ')
      .replace(/θ/g, '\\theta ')
      .replace(/λ/g, '\\lambda ')
      .replace(/Δ/g, '\\Delta ')
  )
}

export async function recognizeImage(
  imageDataUrl: string,
  mode: OcrMode,
  settings: PluginSettings,
  overrideEngine?: OcrEngineId
): Promise<OcrResult> {
  const start = performance.now()
  const api = window.mingmou
  if (!api) {
    return {
      ok: false,
      engine: settings.engine,
      engineLabel: getEngineLabel(settings.engine),
      mode,
      text: '',
      lines: [],
      elapsedMs: 0,
      error: '未检测到 uTools preload 环境'
    }
  }

  let engine: OcrEngineId = overrideEngine || settings.engine

  // For formula mode, if BYOK API is configured and engine isn't explicitly overridden, prefer BYOK for true LaTeX
  if (
    !overrideEngine &&
    mode === 'formula' &&
    engine !== 'byok-api' &&
    settings.byok.baseUrl.trim() &&
    settings.byok.model.trim()
  ) {
    engine = 'byok-api'
  }

  // Verify selected ONNX model is installed; gracefully fall back to Windows OCR if not
  let fallbackNote: string | undefined
  if (engine === 'ppocr-v4' || engine === 'ppocr-v5') {
    const statuses = api.getModelsStatus()
    if (!statuses[engine]?.installed) {
      fallbackNote = `${getEngineLabel(engine)} 尚未下载，已自动回退至 Windows 系统内置 OCR`
      engine = 'windows-ocr'
    }
  }

  try {
    if (engine === 'byok-api') {
      const content = await runByokVisionOcr(settings.byok, imageDataUrl, mode)
      const elapsedMs = Math.round(performance.now() - start)
      if (mode === 'table') {
        const table = parseMarkdownTable(content)
        return {
          ok: true,
          engine,
          engineLabel: `${getEngineLabel(engine)} (${settings.byok.model})`,
          mode,
          text: table.markdown || content,
          lines: [],
          table,
          elapsedMs
        }
      }
      if (mode === 'formula') {
        return {
          ok: true,
          engine,
          engineLabel: `${getEngineLabel(engine)} (${settings.byok.model})`,
          mode,
          text: content,
          latex: content,
          lines: [],
          elapsedMs
        }
      }
      return {
        ok: true,
        engine,
        engineLabel: `${getEngineLabel(engine)} (${settings.byok.model})`,
        mode,
        text: content,
        lines: [],
        elapsedMs
      }
    }

    let lines: OcrLine[] = []
    let text = ''

    if (engine === 'ppocr-v4' || engine === 'ppocr-v5') {
      const res = await runOnnxOcr(engine, imageDataUrl)
      lines = res.lines
      text = res.text
    } else {
      if (api.platform !== 'win32') {
        throw new Error('当前非 Windows 系统，请点击「模型管理」下载 PP-OCRv4/v5 离线模型或配置自定义 API')
      }
      const res = await api.runWindowsOcr(imageDataUrl, settings.windowsOcrLang)
      if (!res.ok) throw new Error(res.error || 'Windows 原生 OCR 识别失败')
      lines = res.lines || []
      text = res.text || ''
    }

    const elapsedMs = Math.round(performance.now() - start)

    if (mode === 'table') {
      const table = reconstructTableFromOcrLines(lines)
      return {
        ok: true,
        engine,
        engineLabel: getEngineLabel(engine),
        mode,
        text: table.markdown || text,
        lines,
        table,
        elapsedMs,
        note: fallbackNote || '已离线按坐标重构表格；如遇复杂合并单元格，可在设置中接入自定义视觉 API'
      }
    }

    if (mode === 'formula') {
      const latex = heuristicTextToLatex(text)
      return {
        ok: true,
        engine,
        engineLabel: getEngineLabel(engine),
        mode,
        text: latex,
        latex,
        lines,
        elapsedMs,
        note: fallbackNote || '离线纯文字引擎仅支持基础公式转换；复杂分式/积分/矩阵建议在设置中填写免费视觉 API（如智谱 GLM-4V-Flash）'
      }
    }

    return {
      ok: true,
      engine,
      engineLabel: getEngineLabel(engine),
      mode,
      text,
      lines,
      elapsedMs,
      note: fallbackNote
    }
  } catch (err) {
    return {
      ok: false,
      engine,
      engineLabel: getEngineLabel(engine),
      mode,
      text: '',
      lines: [],
      elapsedMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : String(err)
    }
  }
}
