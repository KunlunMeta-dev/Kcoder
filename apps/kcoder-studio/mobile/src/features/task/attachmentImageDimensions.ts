/** Preview decoding is optional; unsupported browser codecs must not rewrite the source. */
export async function attachmentImageDimensions(blob: Blob | undefined, _uri: string, signal?: AbortSignal): Promise<{ width: number; height: number } | null> {
  if (!blob || typeof globalThis.Image !== "function" || !globalThis.URL?.createObjectURL) return null;
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise(resolve => {
      const image = new Image();
      const finish = (value: { width: number; height: number } | null) => {
        clearTimeout(timer); signal?.removeEventListener("abort", abort); image.onload = null; image.onerror = null;
        image.src = ""; resolve(value);
      };
      const abort = () => finish(null);
      const timer = setTimeout(() => finish(null), 10_000);
      image.onload = () => finish(image.naturalWidth > 0 && image.naturalHeight > 0
        ? { width: image.naturalWidth, height: image.naturalHeight } : null);
      image.onerror = () => finish(null);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort(); else image.src = url;
    });
  } finally { URL.revokeObjectURL(url); }
}
