import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.resolve(__dirname, '../public')

// Tiny zero-dep PNG encoder for crisp custom vector-rasterized 128x128 plugin icons
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crcBuf])
}

function encodePng(w, h, rgba) {
  const raw = Buffer.alloc(h * (1 + w * 4))
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0
    rgba.copy(raw, y * (1 + w * 4) + 1, y * w * 4, (y + 1) * w * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function blendPixel(buf, w, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= w || y >= w || a <= 0) return
  const idx = (y * w + x) * 4
  const sa = Math.min(1, a)
  const da = buf[idx + 3] / 255
  const oa = sa + da * (1 - sa)
  if (oa <= 0) return
  buf[idx] = Math.round((r * sa + buf[idx] * da * (1 - sa)) / oa)
  buf[idx + 1] = Math.round((g * sa + buf[idx + 1] * da * (1 - sa)) / oa)
  buf[idx + 2] = Math.round((b * sa + buf[idx + 2] * da * (1 - sa)) / oa)
  buf[idx + 3] = Math.round(oa * 255)
}

function sdfRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r
  const qy = Math.abs(py - cy) - hh + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}

function drawRoundedRect(buf, w, x, y, rw, rh, rad, c1, c2) {
  const cx = x + rw / 2
  const cy = y + rh / 2
  for (let py = 0; py < w; py++) {
    for (let px = 0; px < w; px++) {
      const d = sdfRoundRect(px + 0.5, py + 0.5, cx, cy, rw / 2, rh / 2, rad)
      if (d < 1) {
        const cov = Math.max(0, Math.min(1, 0.5 - d))
        const t = Math.max(0, Math.min(1, ((px - x) / rw * 0.65 + (py - y) / rh * 0.35)))
        const r = c1[0] + (c2[0] - c1[0]) * t
        const g = c1[1] + (c2[1] - c1[1]) * t
        const b = c1[2] + (c2[2] - c1[2]) * t
        blendPixel(buf, w, px, py, r, g, b, cov)
      }
    }
  }
}

function drawLine(buf, w, x0, y0, x1, y1, thickness, color) {
  const dx = x1 - x0
  const dy = y1 - y0
  const len2 = dx * dx + dy * dy || 1
  const pad = Math.ceil(thickness + 2)
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - pad))
  const maxX = Math.min(w - 1, Math.ceil(Math.max(x0, x1) + pad))
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - pad))
  const maxY = Math.min(w - 1, Math.ceil(Math.max(y0, y1) + pad))
  for (let py = minY; py <= maxY; py++) {
    for (let px = minX; px <= maxX; px++) {
      const t = Math.max(0, Math.min(1, ((px + 0.5 - x0) * dx + (py + 0.5 - y0) * dy) / len2))
      const dist = Math.hypot(px + 0.5 - (x0 + t * dx), py + 0.5 - (y0 + t * dy)) - thickness / 2
      if (dist < 1) {
        blendPixel(buf, w, px, py, color[0], color[1], color[2], Math.max(0, Math.min(1, 0.5 - dist)) * (color[3] ?? 1))
      }
    }
  }
}

function drawRing(buf, w, cx, cy, r, thickness, color) {
  for (let py = 0; py < w; py++) {
    for (let px = 0; px < w; px++) {
      const dist = Math.abs(Math.hypot(px + 0.5 - cx, py + 0.5 - cy) - r) - thickness / 2
      if (dist < 1) {
        blendPixel(buf, w, px, py, color[0], color[1], color[2], Math.max(0, Math.min(1, 0.5 - dist)) * (color[3] ?? 1))
      }
    }
  }
}

function drawCorners(buf, w, m, arm, thick, col) {
  // 4 viewfinder corners
  drawLine(buf, w, m, m, m + arm, m, thick, col)
  drawLine(buf, w, m, m, m, m + arm, thick, col)
  drawLine(buf, w, w - m, m, w - m - arm, m, thick, col)
  drawLine(buf, w, w - m, m, w - m, m + arm, thick, col)
  drawLine(buf, w, m, w - m, m + arm, w - m, thick, col)
  drawLine(buf, w, m, w - m, m, w - m - arm, thick, col)
  drawLine(buf, w, w - m, w - m, w - m - arm, w - m, thick, col)
  drawLine(buf, w, w - m, w - m, w - m, w - m - arm, thick, col)
}

function makeIcon(c1, c2, drawFg) {
  const S = 128
  const buf = Buffer.alloc(S * S * 4)
  drawRoundedRect(buf, S, 8, 8, 112, 112, 28, c1, c2)
  drawFg(buf, S)
  return encodePng(S, S, buf)
}

const WHITE = [255, 255, 255, 0.96]
const SOFT = [255, 255, 255, 0.65]

// 1. Main Logo: Deep indigo-teal gradient + viewfinder + iris eye + HDR scanline
fs.writeFileSync(
  path.join(outDir, 'logo.png'),
  makeIcon([18, 92, 232], [14, 165, 198], (b, s) => {
    drawCorners(b, s, 28, 18, 7, WHITE)
    drawRing(b, s, 64, 64, 17, 6.5, WHITE)
    drawRoundedRect(b, s, 57, 57, 14, 14, 7, [255, 230, 128], [255, 176, 56])
    drawLine(b, s, 26, 64, 102, 64, 3.5, [255, 255, 255, 0.45])
  })
)

// 2. ocr.png: Screenshot OCR (sky blue)
fs.writeFileSync(
  path.join(outDir, 'ocr.png'),
  makeIcon([37, 99, 235], [56, 189, 248], (b, s) => {
    drawCorners(b, s, 28, 18, 7, WHITE)
    drawLine(b, s, 44, 52, 84, 52, 6.5, WHITE)
    drawLine(b, s, 44, 68, 78, 68, 6.5, WHITE)
    drawLine(b, s, 44, 84, 66, 84, 6.5, SOFT)
  })
)

// 3. ocr-copy.png: OCR + Copy (emerald)
fs.writeFileSync(
  path.join(outDir, 'ocr-copy.png'),
  makeIcon([16, 185, 129], [20, 184, 166], (b, s) => {
    drawCorners(b, s, 26, 15, 6, SOFT)
    drawLine(b, s, 46, 46, 86, 46, 6, WHITE)
    drawLine(b, s, 46, 46, 46, 86, 6, WHITE)
    drawLine(b, s, 86, 46, 86, 86, 6, WHITE)
    drawLine(b, s, 46, 86, 86, 86, 6, WHITE)
    drawLine(b, s, 56, 62, 76, 62, 5.5, WHITE)
    drawLine(b, s, 56, 74, 72, 74, 5.5, WHITE)
  })
)

// 4. ocr-translate.png: OCR + Translate (violet)
fs.writeFileSync(
  path.join(outDir, 'ocr-translate.png'),
  makeIcon([124, 58, 237], [168, 85, 247], (b, s) => {
    drawCorners(b, s, 26, 15, 6, SOFT)
    drawLine(b, s, 42, 48, 74, 48, 6.5, WHITE)
    drawLine(b, s, 58, 38, 58, 78, 6.5, WHITE)
    drawLine(b, s, 46, 72, 72, 56, 5.5, WHITE)
    drawLine(b, s, 68, 88, 84, 54, 6, WHITE)
    drawLine(b, s, 84, 54, 96, 88, 6, WHITE)
    drawLine(b, s, 74, 76, 90, 76, 5.5, WHITE)
  })
)

// 5. ocr-table.png: Table -> Excel (amber-orange)
fs.writeFileSync(
  path.join(outDir, 'ocr-table.png'),
  makeIcon([234, 88, 12], [245, 158, 11], (b, s) => {
    const m = 34
    const e = 94
    drawLine(b, s, m, m, e, m, 6.5, WHITE)
    drawLine(b, s, m, e, e, e, 6.5, WHITE)
    drawLine(b, s, m, m, m, e, 6.5, WHITE)
    drawLine(b, s, e, m, e, e, 6.5, WHITE)
    drawLine(b, s, m, 54, e, 54, 5.5, WHITE)
    drawLine(b, s, m, 74, e, 74, 5.5, SOFT)
    drawLine(b, s, 60, m, 60, e, 5.5, WHITE)
  })
)

// 6. ocr-formula.png: Formula -> LaTeX (rose-pink)
fs.writeFileSync(
  path.join(outDir, 'ocr-formula.png'),
  makeIcon([225, 29, 72], [244, 63, 94], (b, s) => {
    // Sigma symbol
    drawLine(b, s, 86, 36, 44, 36, 7, WHITE)
    drawLine(b, s, 44, 36, 68, 64, 7, WHITE)
    drawLine(b, s, 68, 64, 44, 92, 7, WHITE)
    drawLine(b, s, 44, 92, 86, 92, 7, WHITE)
    drawLine(b, s, 86, 36, 86, 44, 7, WHITE)
    drawLine(b, s, 86, 84, 86, 92, 7, WHITE)
  })
)

console.log('Generated 6 plugin PNG icons in public/')
