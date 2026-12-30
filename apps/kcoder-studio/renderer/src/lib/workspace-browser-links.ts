// The active pane owns the destination. Do not deliver the same click to
// retained workbenches, or reuse the default label across unrelated targets.
type OpenLink = (url: string) => void
let active: OpenLink | undefined

export function registerWorkspaceBrowserLinks(open: OpenLink) {
  active = open
  return () => {
    if (active === open) active = undefined
  }
}

export function openWorkspaceLink(url: string) {
  if (!active) return false
  active(url)
  return true
}
