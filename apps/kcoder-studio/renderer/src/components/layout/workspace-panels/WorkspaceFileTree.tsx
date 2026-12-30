import { FileTree, useFileTree } from '@pierre/trees/react'
import type { FileTreeDirectoryHandle, FileTreeItemHandle } from '@pierre/trees'
import { RefreshCw, Search } from 'lucide-react'
import type { CSSProperties } from 'react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import type { MenuPosition } from '@/components/common/ActionMenu'
import type { WorkspaceFileEntry } from '@/types/workspace-files'

const EMPTY_WORKSPACE_FILE_ENTRIES: WorkspaceFileEntry[] = []

const PIERRE_WORKSPACE_FILE_TREE_CSS = `
  :host {
    --trees-bg-override: transparent;
    --trees-bg-muted-override: rgb(var(--color-bg-surface));
    --trees-fg-override: rgb(var(--color-text-secondary));
    --trees-fg-muted-override: rgb(var(--color-text-muted));
    --trees-border-color-override: rgb(var(--color-border));
    --trees-selected-bg-override: rgb(var(--color-bg-surface));
    --trees-selected-fg-override: rgb(var(--color-text-primary));
    --trees-selected-focused-border-color-override: rgb(20 184 166);
    --trees-focus-ring-color-override: rgb(20 184 166 / 0.35);
    --trees-focus-ring-width-override: 1px;
    --trees-focus-ring-offset-override: 0px;
    --trees-gap-override: 2px;
    --trees-level-gap-override: 6px;
    --trees-item-padding-x-override: 4px;
    --trees-item-margin-x-override: 0px;
    --trees-padding-inline-override: 4px;
    --trees-indent-guide-bg-override: rgb(var(--color-border));
    --trees-scrollbar-thumb-override: rgb(224 224 224 / 0.55);
    --trees-file-icon-color: rgb(var(--color-text-muted));
    --trees-file-icon-color-default: rgb(var(--color-text-muted));
    --trees-icon-blue: rgb(var(--color-text-muted));
    --trees-icon-cyan: rgb(var(--color-text-muted));
    --trees-icon-green: rgb(var(--color-text-muted));
    --trees-icon-indigo: rgb(var(--color-text-muted));
    --trees-icon-mauve: rgb(var(--color-text-muted));
    --trees-icon-orange: rgb(var(--color-text-muted));
    --trees-icon-pink: rgb(var(--color-text-muted));
    --trees-icon-purple: rgb(var(--color-text-muted));
    --trees-icon-red: rgb(var(--color-text-muted));
    --trees-icon-teal: rgb(var(--color-text-muted));
    --trees-icon-vermilion: rgb(var(--color-text-muted));
    --trees-icon-yellow: rgb(var(--color-text-muted));
    font-family: var(--font-ui);
    font-size: var(--text-sm);
    color: rgb(var(--color-text-secondary));
    background: transparent !important;
  }
  button[data-type='item'] {
    box-sizing: border-box;
    border-radius: 6px;
    color: rgb(var(--color-text-secondary));
    background: transparent;
    background-clip: padding-box;
  }
  button[data-type='item']:hover {
    color: rgb(var(--color-text-primary));
    background: rgb(var(--color-bg-surface));
    box-shadow:
      0 0 0 1px rgb(var(--color-bg-base)),
      0 1px 2px rgb(0 0 0 / 0.04);
  }
  button[data-type='item'][data-item-selected] {
    color: rgb(var(--color-text-primary));
    background: rgb(var(--color-bg-surface)) !important;
    box-shadow:
      0 0 0 1px rgb(var(--color-bg-base)),
      0 1px 2px rgb(0 0 0 / 0.04);
  }
  button[data-type='item'][data-item-selected='true']:has(+ [data-item-selected='true']),
  button[data-type='item'][data-item-selected='true'] + [data-item-selected='true'] {
    border-radius: 6px !important;
  }
  button[data-type='item'][data-item-focused='true']::before,
  button[data-type='item']:focus-visible::before {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--trees-focus-ring-color);
  }
  button[data-type='item'][data-item-focused='true'][data-item-selected='true']::before,
  button[data-type='item'][data-item-selected='true']:focus-visible::before {
    box-shadow: inset 0 0 0 1px var(--trees-selected-focused-border-color);
  }
`

interface WorkspaceFileTreeProps {
  rootPath: string
  activeDirectoryPath: string
  entriesByPath: Record<string, WorkspaceFileEntry[]>
  expandedPaths: Set<string>
  selectedPath?: string | null
  loadingPaths: Set<string>
  error?: string | null
  selectionRevision?: number
  onOpenDirectory: (entry: WorkspaceFileEntry) => void
  onOpenFile: (entry: WorkspaceFileEntry) => void
  onRefresh: () => void
  onSearch?: (query: string, cancellationToken: string) => Promise<WorkspaceFileEntry[]>
  onSelectionFiltered?: (hidden: boolean) => void
  onEntryContextMenu?: (
    entry: WorkspaceFileEntry,
    position: MenuPosition,
    close: () => void
  ) => void
}

interface WorkspaceTreeModel {
  paths: string[]
  entryByTreePath: Map<string, WorkspaceFileEntry>
  selectedTreePath: string | null
  expandedTreePaths: string[]
}

function normalizeWorkspacePath(path: string) {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

function relativeWorkspacePath(rootPath: string, path: string) {
  const root = normalizeWorkspacePath(rootPath)
  const target = normalizeWorkspacePath(path)

  if (!root || target === root) return ''
  if (target.startsWith(`${root}/`)) return target.slice(root.length + 1)
  return target.replace(/^\/+/, '')
}

function treePathForEntry(rootPath: string, entry: WorkspaceFileEntry) {
  const relativePath = relativeWorkspacePath(rootPath, entry.path) || entry.name
  return entry.isDirectory ? `${relativePath.replace(/\/+$/, '')}/` : relativePath
}

function lookupTreePathCandidates(path: string) {
  const normalizedPath = path.replace(/\/+$/, '')
  return [path, normalizedPath, `${normalizedPath}/`]
}

function createWorkspaceTreeModel({
  activeDirectoryPath,
  entriesByPath,
  expandedPaths,
  rootPath,
  selectedPath,
  searchEntries = [],
}: {
  activeDirectoryPath: string
  entriesByPath: Record<string, WorkspaceFileEntry[]>
  expandedPaths: Set<string>
  rootPath: string
  selectedPath?: string | null
  searchEntries?: WorkspaceFileEntry[]
}): WorkspaceTreeModel {
  const entriesByCanonicalTreePath = new Map<string, WorkspaceFileEntry>()
  const entryByTreePath = new Map<string, WorkspaceFileEntry>()

  Object.values(entriesByPath).forEach(entries => {
    entries.forEach(entry => {
      const canonicalTreePath = treePathForEntry(rootPath, entry).replace(/\/+$/, '')
      const previousEntry = entriesByCanonicalTreePath.get(canonicalTreePath)
      if (!previousEntry || entry.isDirectory) {
        entriesByCanonicalTreePath.set(canonicalTreePath, entry)
      }
    })
  })

  searchEntries.forEach(entry => {
    const relativePath = relativeWorkspacePath(rootPath, entry.path)
    const segments = relativePath.split('/').filter(Boolean)
    for (let index = 1; index < segments.length; index += 1) {
      const ancestorRelativePath = segments.slice(0, index).join('/')
      const ancestorPath = `${normalizeWorkspacePath(rootPath)}/${ancestorRelativePath}`
      if (!entriesByCanonicalTreePath.has(ancestorRelativePath)) {
        entriesByCanonicalTreePath.set(ancestorRelativePath, {
          name: segments[index - 1],
          path: ancestorPath,
          isDirectory: true,
          size: 0,
        })
      }
    }
    const canonicalTreePath = treePathForEntry(rootPath, entry).replace(/\/+$/, '')
    entriesByCanonicalTreePath.set(canonicalTreePath, entry)
  })

  const treePaths = Array.from(entriesByCanonicalTreePath.entries())
    .map(([treePath, entry]) => {
      entryByTreePath.set(treePath, entry)
      if (!entry.isDirectory) return treePath

      const directoryPath = `${treePath}/`
      entryByTreePath.set(directoryPath, entry)
      return directoryPath
    })
    .sort((left, right) => left.localeCompare(right))

  const expandedTreePaths = Array.from(expandedPaths)
    .map(path => {
      const relativePath = relativeWorkspacePath(rootPath, path)
      return relativePath ? `${relativePath.replace(/\/+$/, '')}/` : null
    })
    .filter((path): path is string => Boolean(path))

  searchEntries.forEach(entry => {
    const segments = relativeWorkspacePath(rootPath, entry.path).split('/').filter(Boolean)
    for (let index = 1; index < segments.length; index += 1) {
      expandedTreePaths.push(`${segments.slice(0, index).join('/')}/`)
    }
  })

  const activeTreePath = relativeWorkspacePath(rootPath, activeDirectoryPath)
  const selectedRelativePath = selectedPath ? relativeWorkspacePath(rootPath, selectedPath) : null
  const selectedTreePath = selectedRelativePath
    ? entriesByCanonicalTreePath.get(selectedRelativePath)?.isDirectory
      ? `${selectedRelativePath.replace(/\/+$/, '')}/`
      : selectedRelativePath
    : activeTreePath
      ? `${activeTreePath.replace(/\/+$/, '')}/`
      : null

  return {
    paths: treePaths,
    entryByTreePath,
    selectedTreePath,
    expandedTreePaths,
  }
}

function getEntryByTreePath(entries: Map<string, WorkspaceFileEntry>, treePath: string) {
  for (const candidate of lookupTreePathCandidates(treePath)) {
    const entry = entries.get(candidate)
    if (entry) return entry
  }
  return null
}

function isDirectoryHandle(item: FileTreeItemHandle | null): item is FileTreeDirectoryHandle {
  if (!item) return false

  const candidate = item as FileTreeItemHandle & {
    expand?: unknown
    isDirectory?: unknown
  }
  if (typeof candidate.isDirectory === 'function') {
    return candidate.isDirectory()
  }
  return typeof candidate.expand === 'function'
}

function WorkspacePierreFileTree({
  modelKey,
  treeModel,
  query,
  onOpenDirectory,
  onOpenFile,
  onEntryContextMenu,
}: {
  modelKey: string
  treeModel: WorkspaceTreeModel
  query: string
  onOpenDirectory: (entry: WorkspaceFileEntry) => void
  onOpenFile: (entry: WorkspaceFileEntry) => void
  onEntryContextMenu?: (
    entry: WorkspaceFileEntry,
    position: MenuPosition,
    close: () => void
  ) => void
}) {
  // Pierre saves the selection callback when creating the model and later React renders
  // do not replace it automatically. Forward through a ref to the latest callback so
  // edit-state changes cannot invoke stale navigation logic from model creation.
  const onOpenDirectoryRef = useRef(onOpenDirectory)
  const onOpenFileRef = useRef(onOpenFile)
  // Pierre saves the context-menu composition when creating the model, so forward through a ref
  // to the latest handler as well.
  const onEntryContextMenuRef = useRef(onEntryContextMenu)

  useEffect(() => {
    onOpenDirectoryRef.current = onOpenDirectory
    onOpenFileRef.current = onOpenFile
    onEntryContextMenuRef.current = onEntryContextMenu
  }, [onEntryContextMenu, onOpenDirectory, onOpenFile])

  const { model } = useFileTree({
    composition: {
      contextMenu: {
        enabled: true,
        onOpen: (item, context) => {
          const handler = onEntryContextMenuRef.current
          if (!handler) return

          const entry = getEntryByTreePath(treeModel.entryByTreePath, item.path)
          if (!entry) {
            // Closing Pierre's empty menu state keeps its keyboard guard from swallowing the
            // tree's arrow keys.
            context.close()
            return
          }

          handler(
            entry,
            {
              left: context.anchorRect?.left ?? 0,
              top: context.anchorRect?.top ?? 0,
            },
            // Called by the portal menu when it closes; close() is a no-op when already closed.
            () => context.close()
          )
        },
      },
    },
    density: 'compact',
    flattenEmptyDirectories: true,
    icons: { set: 'complete', colored: false },
    initialExpandedPaths: treeModel.expandedTreePaths,
    initialSelectedPaths: treeModel.selectedTreePath ? [treeModel.selectedTreePath] : [],
    itemHeight: 28,
    onSelectionChange: selectedPaths => {
      const nextPath = selectedPaths[0]
      if (!nextPath) return

      const entry = getEntryByTreePath(treeModel.entryByTreePath, nextPath)
      if (!entry) return

      if (entry.isDirectory) {
        const item = model.getItem(nextPath)
        if (isDirectoryHandle(item)) {
          item.expand()
        }
        onOpenDirectoryRef.current(entry)
      } else {
        onOpenFileRef.current(entry)
      }
    },
    paths: treeModel.paths,
    search: false,
    unsafeCSS: PIERRE_WORKSPACE_FILE_TREE_CSS,
  })

  useEffect(() => {
    model.setSearch(query.trim() || null)
  }, [model, query])

  useEffect(() => {
    treeModel.expandedTreePaths.forEach(path => {
      const item = model.getItem(path)
      if (isDirectoryHandle(item)) {
        item.expand()
      }
    })
  }, [model, treeModel.expandedTreePaths])

  return (
    <FileTree
      key={modelKey}
      data-testid="workspace-file-tree-pierre"
      model={model}
      onClickCapture={event => {
        // Pierre emits no selection change for the already selected row.
        // Inspect its shadow tree before it applies a new selection.
        const selected = treeModel.selectedTreePath
        if (
          !selected ||
          event.button !== 0 ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.altKey
        )
          return
        const row = event.nativeEvent
          .composedPath()
          .find(
            node =>
              node instanceof HTMLElement &&
              node.dataset.itemPath === selected &&
              node.dataset.itemSelected === 'true'
          )
        if (!row) return
        const entry = getEntryByTreePath(treeModel.entryByTreePath, selected)
        if (entry && !entry.isDirectory) onOpenFile(entry)
      }}
      className="block h-full min-h-0 w-full"
      style={
        {
          '--trees-border-color-override': 'rgb(var(--color-border))',
          '--trees-fg-override': 'rgb(var(--color-text-secondary))',
          '--trees-selected-bg-override': 'rgb(var(--color-bg-surface))',
        } as CSSProperties
      }
    />
  )
}

export function WorkspaceFileTree({
  rootPath,
  activeDirectoryPath,
  entriesByPath,
  expandedPaths,
  selectedPath,
  loadingPaths,
  error,
  selectionRevision = 0,
  onOpenDirectory,
  onOpenFile,
  onRefresh,
  onSearch,
  onSelectionFiltered,
  onEntryContextMenu,
}: WorkspaceFileTreeProps) {
  const { t } = useTranslation('common')
  const [query, setQuery] = useState('')
  const [searchResult, setSearchResult] = useState<{
    query: string
    entries: WorkspaceFileEntry[]
    loading: boolean
    failed: boolean
  }>({ query: '', entries: [], loading: false, failed: false })
  const normalizedQuery = query.trim()
  const searchActive = Boolean(normalizedQuery && onSearch)
  const currentSearchResult = searchResult.query === normalizedQuery ? searchResult : null
  const searchEntries = searchActive
    ? (currentSearchResult?.entries ?? EMPTY_WORKSPACE_FILE_ENTRIES)
    : EMPTY_WORKSPACE_FILE_ENTRIES
  const searchLoading = searchActive && (currentSearchResult?.loading ?? true)
  const searchFailed = searchActive && (currentSearchResult?.failed ?? false)
  // Only visible results may own toolbar mutations. Keep the editor open
  // and fail closed while the new result set is pending or unavailable.
  const selectionFiltered = Boolean(normalizedQuery) && (!selectedPath || (searchActive
    ? !searchEntries.some(entry => entry.path === selectedPath)
    : !relativeWorkspacePath(rootPath, selectedPath).toLowerCase().includes(normalizedQuery.toLowerCase())))
  useLayoutEffect(() => {
    onSelectionFiltered?.(selectionFiltered)
  }, [onSelectionFiltered, selectionFiltered])

  useEffect(() => {
    if (!normalizedQuery || !onSearch) {
      return
    }

    let stale = false
    const cancellationToken = `file-tree-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const timer = window.setTimeout(() => {
      if (stale) return
      setSearchResult({ query: normalizedQuery, entries: [], loading: true, failed: false })
      void onSearch(normalizedQuery, cancellationToken).then(
        entries => {
          if (stale) return
          setSearchResult({ query: normalizedQuery, entries, loading: false, failed: false })
        },
        () => {
          if (stale) return
          setSearchResult({ query: normalizedQuery, entries: [], loading: false, failed: true })
        }
      )
    }, 80)

    return () => {
      stale = true
      window.clearTimeout(timer)
    }
  }, [normalizedQuery, onSearch])

  const treeModel = useMemo(
    () =>
      createWorkspaceTreeModel({
        activeDirectoryPath,
        entriesByPath,
        expandedPaths,
        rootPath,
        searchEntries,
        selectedPath: selectionFiltered ? null : selectedPath,
      }),
    [activeDirectoryPath, entriesByPath, expandedPaths, rootPath, searchEntries, selectedPath, selectionFiltered]
  )
  const loadingRoot = loadingPaths.has(rootPath)
  const searchEmpty = Boolean(
    normalizedQuery && onSearch && !searchLoading && !searchFailed && searchEntries.length === 0
  )
  const modelKey = useMemo(
    () =>
      `${treeModel.paths.join('\n')}::${treeModel.expandedTreePaths.join('\n')}::${treeModel.selectedTreePath ?? ''}::${selectionRevision}`,
    [selectionRevision, treeModel.expandedTreePaths, treeModel.paths, treeModel.selectedTreePath]
  )
  return (
    <aside
      data-testid="workspace-file-tree"
      className="flex h-full min-h-0 min-w-0 w-full shrink-0 flex-col bg-background"
    >
      <div className="px-3 pb-1.5 pt-2">
        <div className="flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5">
          <Search className="h-3.5 w-3.5 text-text-muted" />
          <input
            data-testid="workspace-file-search-input"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={t('workbench.workspace_file_search', '筛选文件...')}
            aria-label={t('workbench.workspace_file_search', '筛选文件...')}
            className="min-w-0 flex-1 bg-transparent text-xs leading-4 outline-none placeholder:text-text-muted"
          />
          <button
            type="button"
            data-testid="workspace-file-refresh-button"
            onClick={onRefresh}
            className="flex h-8 w-8 items-center justify-center rounded-md text-text-secondary hover:bg-muted"
            aria-label={t('workbench.workspace_file_refresh', '刷新文件')}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="scrollbar-soft min-h-0 flex-1 overflow-hidden pl-1 pr-2 pb-3">
        {searchLoading && (
          <p
            data-testid="workspace-file-search-loading"
            className="px-2 py-1 text-xs text-text-muted"
          >
            {t('workbench.workspace_file_searching', '正在搜索文件...')}
          </p>
        )}
        {searchFailed && (
          <p data-testid="workspace-file-search-error" className="px-2 py-1 text-xs text-red-500">
            {t('workbench.workspace_file_search_failed', '搜索文件失败')}
          </p>
        )}
        {loadingRoot && (
          <p className="px-2 py-3 text-xs text-text-secondary">
            {t('workbench.workspace_file_loading', '正在加载文件...')}
          </p>
        )}
        {error ? (
          <div className="px-2 py-3 text-xs text-red-500">
            <p>{error}</p>
            <button
              type="button"
              data-testid="workspace-file-tree-retry-button"
              className="mt-2 underline"
              onClick={onRefresh}
            >
              {t('workbench.workspace_file_retry', '重试')}
            </button>
          </div>
        ) : searchEmpty ? (
          <p
            data-testid="workspace-file-search-empty"
            className="px-2 py-3 text-xs text-text-muted"
          >
            {t('workbench.workspace_file_search_empty', '没有匹配的文件')}
          </p>
        ) : treeModel.paths.length > 0 ? (
          <WorkspacePierreFileTree
            key={modelKey}
            modelKey={modelKey}
            treeModel={treeModel}
            query={query}
            onOpenDirectory={onOpenDirectory}
            onOpenFile={onOpenFile}
            onEntryContextMenu={onEntryContextMenu}
          />
        ) : !loadingRoot ? (
          <p className="px-2 py-3 text-xs text-text-muted">
            {t('workbench.workspace_file_empty', '没有文件')}
          </p>
        ) : null}
      </div>
    </aside>
  )
}
