import type { DownloadableModelSpec, ModelFileDisplayInfo } from '../types'

// Display-only catalog (actual fixed download URLs & SHA-256 verification are strictly hardcoded in preload.js).
export const WASM_RUNTIME_INFO: ModelFileDisplayInfo = {
  key: 'ort-wasm',
  filename: 'ort-wasm-simd-threaded.wasm',
  sizeLabel: '12.1 MB（首次下载任意 ONNX 模型时仅需下载一次，压缩传输约 2.1 MB）',
  sizeBytes: 12666427,
  sourceLabel: 'onnxruntime-web 1.21.0 官方 WASM 二进制（纯 WebAssembly，不含外部 JS）',
  sha256: '06b3f98e5aa2fffec1e3ac57a48bf1073828c6624e14d210750bc596c2e35d65'
}

export const DOWNLOADABLE_MODELS: DownloadableModelSpec[] = [
  {
    id: 'ppocr-v4',
    name: 'PP-OCRv4 Mobile',
    badge: '推荐 · 轻量高速',
    description: 'PaddleOCR v4 轻量中英模型，纯 CPU 离线运行，浅色小字与中英混排准确度显著优于系统自带 OCR。',
    totalSizeLabel: '~14.9 MB',
    totalSizeBytes: 15629724,
    files: [
      {
        key: 'det',
        filename: 'det.onnx',
        sizeLabel: '4.5 MB',
        sizeBytes: 4745517,
        sourceLabel: '魔搭 ModelScope RapidAI/RapidOCR（备用 hf-mirror）',
        sha256: 'd2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9'
      },
      {
        key: 'rec',
        filename: 'rec.onnx',
        sizeLabel: '10.4 MB',
        sizeBytes: 10857958,
        sourceLabel: '魔搭 ModelScope RapidAI/RapidOCR（备用 hf-mirror）',
        sha256: '48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b'
      },
      {
        key: 'dict',
        filename: 'dict.txt',
        sizeLabel: '26 KB',
        sizeBytes: 26249,
        sourceLabel: '魔搭 ModelScope RapidAI/RapidOCR',
        sha256: '28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7'
      }
    ]
  },
  {
    id: 'ppocr-v5',
    name: 'PP-OCRv5 Mobile',
    badge: '最新 · 精度增强',
    description: '新一代 PP-OCRv5 端侧模型，更大词表（中/英/日/繁/符号），复杂背景、手写体与生僻字表现更强。',
    totalSizeLabel: '~20.5 MB',
    totalSizeBytes: 21524894,
    files: [
      {
        key: 'det',
        filename: 'det.onnx',
        sizeLabel: '4.6 MB',
        sizeBytes: 4819576,
        sourceLabel: '魔搭 ModelScope RapidAI/RapidOCR',
        sha256: '4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae'
      },
      {
        key: 'rec',
        filename: 'rec.onnx',
        sizeLabel: '15.9 MB',
        sizeBytes: 16631306,
        sourceLabel: '魔搭 ModelScope RapidAI/RapidOCR',
        sha256: '5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5'
      },
      {
        key: 'dict',
        filename: 'dict.txt',
        sizeLabel: '72 KB',
        sizeBytes: 74012,
        sourceLabel: '魔搭 ModelScope RapidAI/RapidOCR',
        sha256: 'd1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b'
      }
    ]
  }
]

export const BYOK_PRESETS = [
  {
    name: '智谱 GLM-4V-Flash（免费额度）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4v-flash',
    isLocal: false
  },
  {
    name: '通义千问 Qwen-VL-Plus',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-vl-plus',
    isLocal: false
  },
  {
    name: 'OpenAI GPT-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    isLocal: false
  },
  {
    name: '本地 Ollama (Qwen2.5-VL)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5vl:7b',
    isLocal: true
  }
]
