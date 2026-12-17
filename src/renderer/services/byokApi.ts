import type { ByokConfig, OcrMode } from '../types'

const PROMPTS: Record<OcrMode, string> = {
  text: '请精确识别图片中的所有文字，保持原有段落与换行结构。只输出识别出的纯文本内容，不要添加任何解释、前缀或 Markdown 代码块包裹。',
  table: '请精确提取图片中的表格，严格输出标准的 Markdown 表格（以 | 分隔列，第二行为 --- 分隔行）。不要添加任何额外说明或代码块围栏。',
  formula: '请将图片中的数学公式精确转换为标准 LaTeX 代码。只输出纯粹的 LaTeX 表达式本身，不要包含 $$、\\[ \\] 或 ```latex 包裹，也不要附加解释文字。'
}

export function cleanLatexOutput(raw: string): string {
  let s = raw.trim()
  s = s.replace(/^```(?:latex|tex|math)?\s*/i, '').replace(/\s*```$/i, '').trim()
  if (s.startsWith('$$') && s.endsWith('$$')) s = s.slice(2, -2).trim()
  else if (s.startsWith('\\[') && s.endsWith('\\]')) s = s.slice(2, -2).trim()
  else if (s.startsWith('$') && s.endsWith('$') && s.length > 2) s = s.slice(1, -1).trim()
  return s
}

export async function runByokVisionOcr(
  config: ByokConfig,
  imageDataUrl: string,
  mode: OcrMode
): Promise<string> {
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, '')
  const model = config.model.trim()
  if (!baseUrl || !model) {
    throw new Error('请先在「设置 → 自定义 API」中填写 Base URL 与视觉模型名称')
  }

  const endpoint = baseUrl.endsWith('/chat/completions')
    ? baseUrl
    : `${baseUrl}/chat/completions`

  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (config.apiKey.trim()) {
    headers['Authorization'] = `Bearer ${config.apiKey.trim()}`
  }

  const body = {
    model,
    temperature: 0,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: PROMPTS[mode] },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      }
    ]
  }

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  })

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error(`API 请求失败 (${resp.status}): ${errText.slice(0, 200) || resp.statusText}`)
  }

  const json = await resp.json() as {
    choices?: { message?: { content?: string | { text?: string }[] } }[]
    error?: { message?: string }
  }
  if (json.error?.message) {
    throw new Error(`API 错误: ${json.error.message}`)
  }

  const content = json.choices?.[0]?.message?.content
  let text = ''
  if (typeof content === 'string') {
    text = content.trim()
  } else if (Array.isArray(content)) {
    text = content.map((p) => p.text || '').join('').trim()
  }

  if (mode === 'formula') return cleanLatexOutput(text)
  if (mode === 'table') {
    return text.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/i, '').trim()
  }
  return text
}
