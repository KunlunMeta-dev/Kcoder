import { Image } from "react-native";

/** Native codecs are used only for dimensions/preview, never to replace uploaded bytes. */
export async function attachmentImageDimensions(_blob: Blob | undefined, uri: string, signal?: AbortSignal): Promise<{ width: number; height: number } | null> {
  return new Promise(resolve => {
    const finish = (value: { width: number; height: number } | null) => {
      clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(value);
    };
    const abort = () => finish(null);
    const timer = setTimeout(abort, 10_000);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else void Image.getSize(uri).then(finish, abort);
  });
}
