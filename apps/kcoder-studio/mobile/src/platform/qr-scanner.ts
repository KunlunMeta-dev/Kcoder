/** Use the browser's decoder without loading an external worker or WASM service. */
export function supportsWebQrScanner(): boolean {
  const browser = globalThis as typeof globalThis & { BarcodeDetector?: unknown };
  return browser.isSecureContext === true && typeof browser.BarcodeDetector === "function"
    && typeof browser.navigator?.mediaDevices?.getUserMedia === "function";
}
