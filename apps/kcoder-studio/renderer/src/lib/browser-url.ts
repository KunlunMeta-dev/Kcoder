// The application URL stays in the public signature for callers that still pass
// it; only http(s) pages are navigable, so its origin no longer matters.
export function normalizeBrowserUrl(value: string, appUrl?: string): string | null
export function normalizeBrowserUrl(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const explicit = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)
  const withProtocol = explicit ? trimmed : `https://${trimmed}`
  try {
    const url = new URL(withProtocol)
    if (
      !explicit &&
      (url.hostname === 'localhost' ||
        url.hostname.endsWith('.localhost') ||
        url.hostname === '[::1]' ||
        (/^127\./.test(url.hostname) && /^\d+(?:\.\d+){3}$/.test(url.hostname)))
    ) {
      return new URL(`http://${trimmed}`).toString()
    }
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}
