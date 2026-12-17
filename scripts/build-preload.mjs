import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

// Copy plaintext preload.js and plaintext native/HdrOcrHelper.cs directly into dist/
// Zero minification, zero obfuscation, zero precompiled .exe binaries in the published package.
const srcPreload = path.join(root, 'src', 'preload', 'preload.js')
const dstPreload = path.join(root, 'dist', 'preload.js')
fs.copyFileSync(srcPreload, dstPreload)

const srcNative = path.join(root, 'native', 'HdrOcrHelper.cs')
const dstNativeDir = path.join(root, 'dist', 'native')
fs.mkdirSync(dstNativeDir, { recursive: true })
fs.copyFileSync(srcNative, path.join(dstNativeDir, 'HdrOcrHelper.cs'))

// Remove any legacy dist/bin directory if present
const legacyBin = path.join(root, 'dist', 'bin')
if (fs.existsSync(legacyBin)) {
  fs.rmSync(legacyBin, { recursive: true, force: true })
}

console.log('Copied plaintext dist/preload.js and dist/native/HdrOcrHelper.cs (0 binaries in dist/)')
