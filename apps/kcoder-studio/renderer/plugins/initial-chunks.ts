interface ChunkingContext {
  getModuleInfo(id: string): { importedIds: readonly string[] } | null
}

function entryGroups(
  startupId: string, standaloneEntries: string[], workbenchEntry: string | undefined, context: ChunkingContext
) {
  const edges = new Map<string, readonly string[]>()
  function dependencies(entries: string[]) {
    const modules = new Set(entries)
    for (const id of modules) {
      const imports = edges.get(id) ?? context.getModuleInfo(id)?.importedIds
      if (!imports) {
        const kind = id === startupId ? 'startup' : 'initial'
        throw new Error(`Missing ${kind} module while grouping chunks: ${id}`)
      }
      edges.set(id, imports)
      for (const imported of imports) modules.add(imported)
    }
    return modules
  }
  return {
    boot: dependencies([startupId]),
    standalone: dependencies(standaloneEntries),
    workbench: workbenchEntry ? dependencies([workbenchEntry]) : undefined,
  }
}

/** Keep the boot and document entry graphs independent from the eager workbench. */
export function createInitialChunkName(startupId: string, standaloneEntries: string[] = [], workbenchEntry?: string) {
  // A watch rebuild can reuse the naming callback with a different graph.
  // Only memoize when the bundler supplies an explicit build boundary.
  let build: { groups?: ReturnType<typeof entryGroups> } | undefined
  function name(id: string, context: ChunkingContext): string | null {
    const groups = build?.groups ?? entryGroups(startupId, standaloneEntries, workbenchEntry, context)
    if (build) build.groups = groups
    if (groups.boot.has(id)) return null
    // Only merge modules already statically required by both entry points.
    // The boot entry and preview-only renderers must remain independent.
    if (groups.standalone.has(id)) return groups.workbench?.has(id) ? 'shared-initial' : null
    return 'workbench-initial'
  }
  name.buildStart = () => { build = {} }
  return name
}
