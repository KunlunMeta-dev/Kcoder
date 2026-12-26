import { Plugin } from 'prosemirror-state'

// Keep display labels outside the document. Copy, undo and submit all use
// the original reference, even when adding or removing another file.
function updatePathLabels(root: HTMLElement) {
  const groups = new Map<string, Map<string, HTMLElement[]>>()
  for (const chip of root.querySelectorAll<HTMLElement>('[data-composer-path]')) {
    const name = chip.dataset.composerSkillLabel
    const path = chip.dataset.composerPath
    if (!name || !path) continue
    const files = groups.get(name) ?? new Map<string, HTMLElement[]>()
    const chips = files.get(path) ?? []
    chips.push(chip)
    files.set(path, chips)
    groups.set(name, files)
  }
  for (const [name, files] of groups) {
    const paths = [...files.keys()]
    const dirs = paths.map(path => path.replaceAll('\\', '/').replace(/\/$/, '').split('/').slice(0, -1))
    let start = 0
    let end = 0
    if (paths.length > 1) {
      while (dirs.every(parts => start < parts.length && parts[start] === dirs[0][start])) start++
      while (dirs.every(parts => parts.length - end > start && parts.at(-1 - end) === dirs[0].at(-1 - end))) end++
    }
    paths.forEach((path, index) => {
      const parts = dirs[index]
      const folder = parts.slice(start, parts.length - end).join('/') || '.'
      const label = paths.length === 1 ? name : folder + (end ? '/…/' : '/') + name
      for (const chip of files.get(path)!) {
        const text = chip.querySelector('.composer-mention-label')
        if (text && text.textContent !== label) text.textContent = label
        if (chip.getAttribute('aria-label') !== label) chip.setAttribute('aria-label', label)
      }
    })
  }
}

export const composerPathLabels = new Plugin({
  view(view) {
    updatePathLabels(view.dom)
    return {
      update(current, previous) {
        if (current.state.doc !== previous.doc) updatePathLabels(current.dom)
      },
    }
  },
})
