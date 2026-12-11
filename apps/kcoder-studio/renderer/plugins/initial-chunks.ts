interface ChunkingContext {
  getModuleInfo(id: string): { importedIds: readonly string[] } | null
}

function entryDependencies(entry: string, context: ChunkingContext): Set<string> {
  const dependencies = new Set([entry])
  for (const id of dependencies) {
    const info = context.getModuleInfo(id)
    if (!info) throw new Error(`Missing initial module while grouping chunks: ${id}`)
    for (const imported of info.importedIds) dependencies.add(imported)
  }
  return dependencies
}

/** Keep the boot and document entry graphs independent from the eager workbench. */
export function createInitialChunkName(startupId: string, standaloneEntries: string[] = []) {
  let isolatedModules: Set<string> | undefined
  return (id: string, context: ChunkingContext): string | null => {
    isolatedModules ??= new Set(
      [startupId, ...standaloneEntries].flatMap(entry => [...entryDependencies(entry, context)])
    )
    return isolatedModules.has(id) ? null : 'workbench-initial'
  }
}
