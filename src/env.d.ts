declare module 'electron' {
  export interface NativeImage {
    isEmpty(): boolean
    toDataURL(): string
  }
  export const clipboard: {
    readImage(): NativeImage
    writeText(text: string): void
    write(data: { text?: string; html?: string }): void
  }
}

declare module 'onnxruntime-web/wasm' {
  export * from 'onnxruntime-common'
}
