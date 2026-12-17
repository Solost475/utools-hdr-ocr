import type { OcrLine, TableData } from '../types'

interface CellBox {
  text: string
  x: number
  y: number
  w: number
  h: number
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

export function buildTableFromRows(rawRows: string[][]): TableData {
  const maxCols = Math.max(1, ...rawRows.map((r) => r.length))
  const rows = rawRows.map((r) => {
    const padded = r.map((c) => c.trim())
    while (padded.length < maxCols) padded.push('')
    return padded
  })

  if (rows.length === 0) {
    return { rows: [], markdown: '', html: '', tsv: '' }
  }

  const header = rows[0]
  const mdLines = [
    '| ' + header.map(escapeMdCell).join(' | ') + ' |',
    '| ' + header.map(() => '---').join(' | ') + ' |',
    ...rows.slice(1).map((r) => '| ' + r.map(escapeMdCell).join(' | ') + ' |')
  ]

  const htmlRows = rows
    .map((r, idx) => {
      const tag = idx === 0 ? 'th' : 'td'
      return `<tr>${r.map((c) => `<${tag}>${escapeHtml(c)}</${tag}>`).join('')}</tr>`
    })
    .join('')

  const html = `<table><thead>${htmlRows.slice(0, htmlRows.indexOf('</tr>') + 5)}</thead><tbody>${htmlRows.slice(htmlRows.indexOf('</tr>') + 5)}</tbody></table>`
  const tsv = rows.map((r) => r.map((c) => c.replace(/\t/g, ' ')).join('\t')).join('\n')

  return {
    rows,
    markdown: mdLines.join('\n'),
    html,
    tsv
  }
}

export function parseMarkdownTable(md: string): TableData {
  const lines = md
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('|'))

  const rows: string[][] = []
  for (const line of lines) {
    const stripped = line.replace(/^\|/, '').replace(/\|$/, '')
    const cells = stripped.split('|').map((c) => c.trim())
    // Skip separator row like | --- | :---: |
    if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '')) continue
    rows.push(cells)
  }

  if (rows.length === 0) {
    const fallback = md
      .replace(/\r/g, '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => l.split(/\t|\s{2,}/).map((c) => c.trim()))
    return buildTableFromRows(fallback)
  }
  return buildTableFromRows(rows)
}

export function reconstructTableFromOcrLines(lines: OcrLine[]): TableData {
  // Split lines that contain wide horizontal gaps between words into individual cell boxes
  const cells: CellBox[] = []
  for (const line of lines) {
    if (line.words && line.words.length > 1) {
      const sortedWords = [...line.words].sort((a, b) => a.x - b.x)
      const avgH = Math.max(10, line.h || 16)
      let curText = sortedWords[0].text
      let curX = sortedWords[0].x
      let curY = sortedWords[0].y
      let curR = sortedWords[0].x + sortedWords[0].w
      let curB = sortedWords[0].y + sortedWords[0].h

      for (let i = 1; i < sortedWords.length; i++) {
        const w = sortedWords[i]
        const gap = w.x - curR
        if (gap > avgH * 1.15) {
          cells.push({ text: curText.trim(), x: curX, y: curY, w: curR - curX, h: curB - curY })
          curText = w.text
          curX = w.x
          curY = w.y
          curR = w.x + w.w
          curB = w.y + w.h
        } else {
          const isCjkJoin =
            /[\u4e00-\u9fff]$/.test(curText) && /^[\u4e00-\u9fff]/.test(w.text)
          curText += (isCjkJoin ? '' : ' ') + w.text
          curY = Math.min(curY, w.y)
          curR = Math.max(curR, w.x + w.w)
          curB = Math.max(curB, w.y + w.h)
        }
      }
      cells.push({ text: curText.trim(), x: curX, y: curY, w: curR - curX, h: curB - curY })
    } else if (line.text.trim()) {
      cells.push({ text: line.text.trim(), x: line.x, y: line.y, w: line.w, h: line.h })
    }
  }

  if (cells.length === 0) return buildTableFromRows([])

  // 1. Group cells into visual rows by Y center overlap
  cells.sort((a, b) => a.y + a.h * 0.5 - (b.y + b.h * 0.5))
  const visualRows: CellBox[][] = []
  for (const cell of cells) {
    const cy = cell.y + cell.h * 0.5
    let placed = false
    for (const row of visualRows) {
      const refY = row.reduce((s, c) => s + c.y + c.h * 0.5, 0) / row.length
      const refH = row.reduce((s, c) => s + c.h, 0) / row.length
      if (Math.abs(cy - refY) <= Math.max(10, Math.min(cell.h, refH) * 0.65)) {
        row.push(cell)
        placed = true
        break
      }
    }
    if (!placed) visualRows.push([cell])
  }

  // 2. Discover column anchors by clustering cell left-X / center-X
  const allIntervals = cells.map((c) => ({ l: c.x, r: c.x + Math.max(4, c.w) })).sort((a, b) => a.l - b.l)
  const colBands: { l: number; r: number }[] = []
  for (const iv of allIntervals) {
    const hit = colBands.find((b) => iv.l <= b.r + 10 && iv.r >= b.l - 10)
    if (hit) {
      // Only merge if overlap is significant (> 25% of narrower box), preventing wide headers from collapsing all cols
      const overlap = Math.min(hit.r, iv.r) - Math.max(hit.l, iv.l)
      const minW = Math.min(hit.r - hit.l, iv.r - iv.l)
      if (overlap >= minW * 0.25) {
        hit.l = Math.min(hit.l, iv.l)
        hit.r = Math.max(hit.r, iv.r)
        continue
      }
    }
    colBands.push({ l: iv.l, r: iv.r })
  }
  colBands.sort((a, b) => a.l - b.l)

  const colCount = Math.max(1, colBands.length)
  const matrix: string[][] = visualRows.map((row) => {
    const out = new Array<string>(colCount).fill('')
    row.sort((a, b) => a.x - b.x)
    for (const cell of row) {
      const cx = cell.x + cell.w * 0.5
      let bestCol = 0
      let bestDist = Infinity
      for (let i = 0; i < colBands.length; i++) {
        const bandMid = (colBands[i].l + colBands[i].r) * 0.5
        const dist = Math.abs(cx - bandMid)
        if (dist < bestDist) {
          bestDist = dist
          bestCol = i
        }
      }
      out[bestCol] = out[bestCol] ? `${out[bestCol]} ${cell.text}` : cell.text
    }
    return out
  })

  return buildTableFromRows(matrix)
}
