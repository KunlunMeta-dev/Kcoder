// Minimal bindings for the shipped Emscripten build, including wasmBinary.
export interface TenVadModule {
  HEAP16: Int16Array
  HEAP32: Int32Array
  HEAPF32: Float32Array
  _malloc(bytes: number): number
  _free(ptr: number): void
  _ten_vad_create(handlePtr: number, hop: number, threshold: number): number
  _ten_vad_process(handle: number, pcm: number, hop: number, probability: number, flag: number): number
  _ten_vad_destroy(handlePtr: number): number
}
export default function createModule(options: { wasmBinary: ArrayBuffer }): Promise<TenVadModule>
