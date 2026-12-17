import * as ort from 'onnxruntime-web/wasm'
import type { OcrLine } from '../types'

interface LoadedOnnxPack {
  modelId: 'ppocr-v4' | 'ppocr-v5'
  detSession: ort.InferenceSession
  recSession: ort.InferenceSession
  vocab: string[]
}

let runtimeConfigured = false
let activePack: LoadedOnnxPack | null = null

function ensureWasmRuntime(): void {
  if (runtimeConfigured) return
  const api = window.mingmou
  if (!api) throw new Error('Preload bridge unavailable')

  const wasmBytes = api.readRuntimeWasmBytes()
  if (!wasmBytes) {
    throw new Error('ONNX WASM 运行时尚未准备，请先在「模型管理」中确认下载或导入本地模型')
  }

  // Use statically bundled JS glue + local Uint8Array wasmBinary (zero remote script loading)
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  ort.env.wasm.wasmBinary = wasmBytes
  runtimeConfigured = true
}

export async function disposeOnnxSessions(): Promise<void> {
  if (!activePack) return
  try { await activePack.detSession.release() } catch { }
  try { await activePack.recSession.release() } catch { }
  activePack = null
}

async function getLoadedPack(modelId: 'ppocr-v4' | 'ppocr-v5'): Promise<LoadedOnnxPack> {
  if (activePack && activePack.modelId === modelId) return activePack
  await disposeOnnxSessions()
  ensureWasmRuntime()

  const api = window.mingmou!
  const detBytes = api.readModelFileBytes(modelId, 'det.onnx')
  const recBytes = api.readModelFileBytes(modelId, 'rec.onnx')
  const dictBytes = api.readModelFileBytes(modelId, 'dict.txt')
  if (!detBytes || !recBytes || !dictBytes) {
    throw new Error(`模型 ${modelId} 文件不完整，请在「模型管理」中重新下载`)
  }

  const dictText = new TextDecoder('utf-8').decode(dictBytes)
  const dictLines = dictText.replace(/\r/g, '').split('\n').filter((l) => l.length > 0)
  // RapidOCR CTC convention: index 0 = blank, 1..N = dict lines, N+1 = space
  const vocab = ['', ...dictLines, ' ']

  const opts: ort.InferenceSession.SessionOptions = {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all'
  }
  const [detSession, recSession] = await Promise.all([
    ort.InferenceSession.create(detBytes, opts),
    ort.InferenceSession.create(recBytes, opts)
  ])

  activePack = { modelId, detSession, recSession, vocab }
  return activePack
}

function loadHtmlImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('无法解码图片'))
    img.src = dataUrl
  })
}

interface RawBox {
  x1: number
  y1: number
  x2: number
  y2: number
  score: number
}

function extractDbBoxes(
  prob: Float32Array,
  w: number,
  h: number,
  scaleX: number,
  scaleY: number,
  origW: number,
  origH: number
): RawBox[] {
  const thresh = 0.3
  const boxThresh = 0.5
  const visited = new Uint8Array(w * h)
  const queue = new Int32Array(w * h)
  const boxes: RawBox[] = []

  for (let y = 0; y < h; y++) {
    const rowOff = y * w
    for (let x = 0; x < w; x++) {
      const startIdx = rowOff + x
      if (visited[startIdx] || prob[startIdx] <= thresh) continue

      let head = 0
      let tail = 0
      queue[tail++] = startIdx
      visited[startIdx] = 1

      let minX = x, maxX = x, minY = y, maxY = y
      let sumProb = 0
      let count = 0

      while (head < tail) {
        const idx = queue[head++]
        const cy = (idx / w) | 0
        const cx = idx - cy * w
        sumProb += prob[idx]
        count++
        if (cx < minX) minX = cx
        if (cx > maxX) maxX = cx
        if (cy < minY) minY = cy
        if (cy > maxY) maxY = cy

        if (cx > 0) {
          const n = idx - 1
          if (!visited[n] && prob[n] > thresh) { visited[n] = 1; queue[tail++] = n }
        }
        if (cx + 1 < w) {
          const n = idx + 1
          if (!visited[n] && prob[n] > thresh) { visited[n] = 1; queue[tail++] = n }
        }
        if (cy > 0) {
          const n = idx - w
          if (!visited[n] && prob[n] > thresh) { visited[n] = 1; queue[tail++] = n }
        }
        if (cy + 1 < h) {
          const n = idx + w
          if (!visited[n] && prob[n] > thresh) { visited[n] = 1; queue[tail++] = n }
        }
      }

      if (count < 6) continue
      const bw = maxX - minX + 1
      const bh = maxY - minY + 1
      if (bw < 3 || bh < 3) continue

      const score = sumProb / count
      if (score < boxThresh) continue

      // Unclip DBNet shrunken text box back to full glyph bounds
      const padY = Math.max(2.5, bh * 0.45)
      const padX = Math.max(3.5, Math.min(bh * 0.65, bw * 0.35 + 4))
      const x1 = Math.max(0, Math.floor((minX - padX) * scaleX))
      const y1 = Math.max(0, Math.floor((minY - padY) * scaleY))
      const x2 = Math.min(origW, Math.ceil((maxX + 1 + padX) * scaleX))
      const y2 = Math.min(origH, Math.ceil((maxY + 1 + padY) * scaleY))
      if (x2 - x1 >= 4 && y2 - y1 >= 4) {
        boxes.push({ x1, y1, x2, y2, score })
      }
    }
  }

  // Sort top-to-bottom, grouping horizontally aligned boxes on the same line
  boxes.sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1)
  for (let i = 0; i < boxes.length - 1; i++) {
    for (let j = i; j >= 0; j--) {
      const cur = boxes[j + 1]
      const prev = boxes[j]
      const minH = Math.min(cur.y2 - cur.y1, prev.y2 - prev.y1)
      const cyCur = (cur.y1 + cur.y2) * 0.5
      const cyPrev = (prev.y1 + prev.y2) * 0.5
      if (Math.abs(cyCur - cyPrev) < minH * 0.55 && cur.x1 < prev.x1) {
        boxes[j] = cur
        boxes[j + 1] = prev
      } else {
        break
      }
    }
  }

  return boxes
}

async function detectBoxes(
  session: ort.InferenceSession,
  img: HTMLImageElement
): Promise<RawBox[]> {
  const origW = img.naturalWidth
  const origH = img.naturalHeight
  const maxSide = 960
  let ratio = 1
  if (Math.max(origW, origH) > maxSide) {
    ratio = maxSide / Math.max(origW, origH)
  }
  const detW = Math.max(32, Math.round((origW * ratio) / 32) * 32)
  const detH = Math.max(32, Math.round((origH * ratio) / 32) * 32)

  const canvas = document.createElement('canvas')
  canvas.width = detW
  canvas.height = detH
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0, detW, detH)
  const rgba = ctx.getImageData(0, 0, detW, detH).data

  const hw = detW * detH
  const inputData = new Float32Array(3 * hw)
  // PaddleOCR DBNet normalization (BGR order, ImageNet mean/std)
  const m0 = 0.485, m1 = 0.456, m2 = 0.406
  const s0 = 1 / 0.229, s1 = 1 / 0.224, s2 = 1 / 0.225
  for (let i = 0; i < hw; i++) {
    const p = i << 2
    const r = rgba[p] / 255
    const g = rgba[p + 1] / 255
    const b = rgba[p + 2] / 255
    inputData[i] = (b - m0) * s0
    inputData[hw + i] = (g - m1) * s1
    inputData[2 * hw + i] = (r - m2) * s2
  }

  const inputName = session.inputNames[0]
  const tensor = new ort.Tensor('float32', inputData, [1, 3, detH, detW])
  const outputs = await session.run({ [inputName]: tensor })
  const outTensor = outputs[session.outputNames[0]]
  const prob = outTensor.data as Float32Array
  const dims = outTensor.dims
  const outH = dims[dims.length - 2]
  const outW = dims[dims.length - 1]

  return extractDbBoxes(prob, outW, outH, origW / outW, origH / outH, origW, origH)
}

async function recognizeCrop(
  session: ort.InferenceSession,
  vocab: string[],
  img: HTMLImageElement,
  box: RawBox,
  cropCanvas: HTMLCanvasElement
): Promise<{ text: string; confidence: number }> {
  const bw = Math.max(1, box.x2 - box.x1)
  const bh = Math.max(1, box.y2 - box.y1)
  const recH = 48
  const recW = Math.max(16, Math.min(1280, Math.round((bw * recH) / bh)))

  cropCanvas.width = recW
  cropCanvas.height = recH
  const ctx = cropCanvas.getContext('2d', { willReadFrequently: true })!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, recW, recH)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, box.x1, box.y1, bw, bh, 0, 0, recW, recH)
  const rgba = ctx.getImageData(0, 0, recW, recH).data

  const hw = recW * recH
  const inputData = new Float32Array(3 * hw)
  // PaddleOCR Rec normalization: BGR, (v/255 - 0.5) / 0.5 = v/127.5 - 1
  for (let i = 0; i < hw; i++) {
    const p = i << 2
    inputData[i] = rgba[p + 2] / 127.5 - 1.0
    inputData[hw + i] = rgba[p + 1] / 127.5 - 1.0
    inputData[2 * hw + i] = rgba[p] / 127.5 - 1.0
  }

  const inputName = session.inputNames[0]
  const tensor = new ort.Tensor('float32', inputData, [1, 3, recH, recW])
  const outputs = await session.run({ [inputName]: tensor })
  const outTensor = outputs[session.outputNames[0]]
  const data = outTensor.data as Float32Array
  const steps = outTensor.dims[1]
  const numClasses = outTensor.dims[2]

  let text = ''
  let confSum = 0
  let confCount = 0
  let prevIdx = 0

  for (let t = 0; t < steps; t++) {
    const off = t * numClasses
    let maxIdx = 0
    let maxVal = data[off]
    for (let c = 1; c < numClasses; c++) {
      const v = data[off + c]
      if (v > maxVal) {
        maxVal = v
        maxIdx = c
      }
    }
    if (maxIdx !== 0 && maxIdx !== prevIdx) {
      const ch = maxIdx < vocab.length ? vocab[maxIdx] : ''
      if (ch) {
        text += ch
        confSum += maxVal
        confCount++
      }
    }
    prevIdx = maxIdx
  }

  return {
    text: text.trim(),
    confidence: confCount > 0 ? confSum / confCount : 0
  }
}

export async function warmUpOnnxModel(modelId: 'ppocr-v4' | 'ppocr-v5'): Promise<void> {
  try {
    await getLoadedPack(modelId)
  } catch {
    // Ignore pre-warm errors (e.g., model not yet downloaded)
  }
}

export async function runOnnxOcr(
  modelId: 'ppocr-v4' | 'ppocr-v5',
  imageDataUrl: string
): Promise<{ text: string; lines: OcrLine[] }> {
  const pack = await getLoadedPack(modelId)
  const img = await loadHtmlImage(imageDataUrl)

  let boxes = await detectBoxes(pack.detSession, img)
  // Fallback for tight single-line crops where DBNet misses
  if (boxes.length === 0 && img.naturalWidth >= 12 && img.naturalHeight >= 8) {
    boxes = [{ x1: 0, y1: 0, x2: img.naturalWidth, y2: img.naturalHeight, score: 1 }]
  }

  const cropCanvas = document.createElement('canvas')
  const lines: OcrLine[] = []
  for (const box of boxes) {
    const rec = await recognizeCrop(pack.recSession, pack.vocab, img, box, cropCanvas)
    if (rec.text) {
      lines.push({
        text: rec.text,
        x: box.x1,
        y: box.y1,
        w: box.x2 - box.x1,
        h: box.y2 - box.y1,
        confidence: rec.confidence
      })
    }
  }

  // Merge horizontally adjacent boxes on the same visual line into readable paragraphs
  const mergedTextLines: string[] = []
  let rowBuf: OcrLine[] = []
  const flushRow = () => {
    if (rowBuf.length === 0) return
    rowBuf.sort((a, b) => a.x - b.x)
    mergedTextLines.push(rowBuf.map((r) => r.text).join('  '))
    rowBuf = []
  }

  for (const line of lines) {
    if (rowBuf.length === 0) {
      rowBuf.push(line)
    } else {
      const ref = rowBuf[0]
      const cyA = ref.y + ref.h * 0.5
      const cyB = line.y + line.h * 0.5
      const minH = Math.min(ref.h, line.h)
      if (Math.abs(cyA - cyB) <= minH * 0.55) {
        rowBuf.push(line)
      } else {
        flushRow()
        rowBuf.push(line)
      }
    }
  }
  flushRow()

  return {
    text: mergedTextLines.join('\n'),
    lines
  }
}
