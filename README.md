# 明眸 OCR (`mingmou-ocr`)

修复 **Windows HDR 截图高亮过曝 / 浅色文字被吞白** 的轻量 uTools OCR 插件。

## 核心架构与透明审计设计

1. **零预编译二进制发行（100% 明文可审计）**
   - 发行包 `dist/` 内**不包含任何 `.exe`、`.dll`、`.node` 等预编译可执行文件**。
   - Windows HDR 抓屏与系统原生 OCR 逻辑以完整明文 C# 源码形式随包提供（`dist/native/HdrOcrHelper.cs`），首次使用时由明文 `dist/preload.js` 调用 Windows 系统自带 `.NET Framework csc.exe` 本地编译并缓存到 `userData/mingmou-ocr/bin/`。
   - `dist/preload.js` 保持纯明文可读 CommonJS，无压缩混淆、无第三方 `node_modules` 依赖，所有参数均经过严格白名单与魔数校验。
2. **修复 Windows HDR 截图过曝**
   - 实时读取 `DisplayConfig`（HDR 状态与 `DISPLAYCONFIG_SDR_WHITE_LEVEL`），使用 DXGI 1.5 `DuplicateOutput1`（FP16 scRGB）+ 线性光中性减光遮罩精准还原真实 SDR 画面。
3. **默认 0 流量系统原生离线 OCR + 可选透明下载高精度模型**
   - 默认调用 Windows 原生 `Windows.Media.Ocr`（0 MB 模型、开箱即用、无限次、完全离线）。
   - ONNX Web 运行时 JS 胶水已静态打包进发行包（无任何 CDN 脚本拉取或动态 `import`）；PP-OCRv4/v5 模型与纯 `.wasm` 二进制仅在用户阅读**来源、体积与 SHA-256 校验值**并明确确认后按需下载，下载完成后严格校验 SHA-256；也支持直接导入本地已有模型目录。
4. **隐私透明与安全存储**
   - 自定义视觉 API（BYOK）明确提示图片外传风险；API Key 经 Windows DPAPI（`CurrentUser`）加密后仅保存在本机 `userData/mingmou-ocr/byok.secret`，不写入 `utools.dbStorage` 同步数据库。

## 构建命令

```powershell
npm install
npm run build
```

构建产物位于 `dist/`，可在「uTools 开发者工具」中直接导入 `dist/plugin.json` 调试或打包发布。
