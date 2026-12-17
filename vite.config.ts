import { defineConfig, type Plugin } from 'vite'
import path from 'node:path'

function stripLegacyKatexFonts(): Plugin {
  return {
    name: 'strip-legacy-katex-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (id.replace(/\\/g, '/').endsWith('katex/dist/katex.min.css')) {
        const cleaned = code.replace(
          /src:url\((fonts\/[^)]+\.woff2)\)\s*format\("woff2"\),url\([^)]+\.woff\)\s*format\("woff"\),url\([^)]+\.ttf\)\s*format\("truetype"\)/g,
          'src:url($1) format("woff2")'
        )
        return { code: cleaned, map: null }
      }
      return null
    }
  }
}

function inlineOrtWasmModule(): Plugin {
  return {
    name: 'inline-ort-wasm-module',
    enforce: 'pre',
    transform(code, id) {
      const norm = id.replace(/\\/g, '/')
      // 1. Statically inline ort-wasm-simd-threaded.mjs into ort.wasm.bundle.min.mjs
      //    and remove all remote fetch / Blob createObjectURL / dynamic import() branches.
      if (norm.endsWith('onnxruntime-web/dist/ort.wasm.bundle.min.mjs')) {
        let out = `import __ortStaticFactory from './ort-wasm-simd-threaded.mjs';\n` + code
        // Remove dynamic fetch->Blob->createObjectURL helper (Ht)
        out = out.replace(
          /Ht=async e=>\{let n=await\(await fetch\(e,\{credentials:"same-origin"\}\)\)\.blob\(\);return URL\.createObjectURL\(n\)\}/g,
          'Ht=async()=>{throw new Error("Remote script loading disabled")}'
        )
        // Remove dynamic import(/*webpackIgnore:true*/e) helper (vr)
        out = out.replace(
          /vr=async e=>\(await import\(\/\*webpackIgnore:true\*\/e\)\)\.default/g,
          'vr=async()=>__ortStaticFactory'
        )
        // Always return statically bundled factory in Yt
        out = out.replace(
          /Yt=async\(e,t,n\)=>\{if\(!e&&!t&&zt&&M&&Xe\(M\)\)return\[void 0,zt\];\{let o="ort-wasm-simd-threaded\.mjs",r=e\?\?Ir\(o,t\),a=!!1&&n&&r&&!Xe\(r,t\),s=a\?await Ht\(r\):r\?\?Pr\(o,t\);return\[a\?s:void 0,await vr\(s\)\]\}\}/g,
          'Yt=async()=>[void 0,__ortStaticFactory]'
        )
        // Prevent Vite from emitting an unused proxy-worker copy of ort.wasm.bundle.min.mjs
        out = out.replace(
          /new URL\("ort\.wasm\.bundle\.min\.mjs",import\.meta\.url\)\.href/g,
          'import.meta.url'
        )
        // Disable unused proxy-worker blob branch (we run numThreads=1, proxy=false)
        out = out.replace(
          /Vt=async\(\)=>\{if\(!M\)throw new Error\("Failed to load proxy worker: cannot determine the script source URL\."\);if\(Xe\(M\)\)return\[void 0,Gt\(\)\];let e=await Ht\(M\);return\[e,Gt\(e\)\]\}/g,
          'Vt=async()=>{throw new Error("Proxy worker disabled")}'
        )
        return { code: out, map: null }
      }

      // 2. Strip Node.js-only dynamic import() dead branches and avoid bundling 12MB .wasm into dist/
      //    (the .wasm binary is supplied at runtime via ort.env.wasm.wasmBinary after user confirmation)
      if (norm.endsWith('onnxruntime-web/dist/ort-wasm-simd-threaded.mjs')) {
        let out = code
        out = out.replace(
          /if\(m\)\{const \{createRequire:a\}=await import\("module"\);var require=a\(import\.meta\.url\),fa=require\("worker_threads"\);global\.Worker=fa\.Worker;n=\(l=!fa\.pc\)&&"em-pthread"==fa\.workerData\}/g,
          'if(false){}'
        )
        out = out.replace(
          /if \(isNode\) isPthread = \(await import\('worker_threads'\)\)\.workerData === 'em-pthread';/g,
          'if (false) isPthread = false;'
        )
        out = out.replace(
          /new URL\("ort-wasm-simd-threaded\.wasm",import\.meta\.url\)/g,
          '({href:"",toString:()=>""})'
        )
        return { code: out, map: null }
      }

      return null
    }
  }
}

function stripCrossorigin(): Plugin {
  return {
    name: 'strip-crossorigin-for-electron-file',
    transformIndexHtml(html) {
      return html.replace(/ crossorigin(?=[ >])/g, '')
    }
  }
}

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  publicDir: path.resolve(__dirname, 'public'),
  plugins: [stripLegacyKatexFonts(), inlineOrtWasmModule(), stripCrossorigin()],
  optimizeDeps: {
    exclude: ['onnxruntime-web']
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'chrome120',
    minify: 'esbuild',
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/app.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: (info) => {
          const name = info.names?.[0] || info.name || ''
          if (name.endsWith('.woff2')) return 'assets/fonts/[name][extname]'
          if (name.endsWith('.css')) return 'assets/app.css'
          return 'assets/[name][extname]'
        }
      }
    }
  }
})
