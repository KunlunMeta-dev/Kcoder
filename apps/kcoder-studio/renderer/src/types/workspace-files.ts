export interface WorkspaceFileEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifiedAt?: string | null
}

export interface WorkspaceTreeResponse {
  path: string
  entries: WorkspaceFileEntry[]
}

export interface WorkspaceTextFileResponse {
  path: string
  name: string
  content: string
  editable: boolean
  revision: string
  truncated: boolean
  size: number
  modifiedAt?: string | null
}

export interface WorkspaceFileChunkResponse {
  path: string
  /** Canonical path when the target resolved a workspace alias. */
  resolvedPath?: string
  name: string
  contentBase64: string
  offset: number
  eof: boolean
  size: number
  modifiedAt?: string | null
  revision?: string
}

export interface WorkspaceUploadResult {
  status: 'uploaded' | 'conflict'
  path: string
  name: string
  size: number
  sha256: string
  revision: string | null
}
export interface WorkspaceUploadOptions {
  signal?: AbortSignal
  onPhase?: (phase: 'uploading' | 'saving' | 'confirming') => void
  onProgress?: (sent: number, total: number) => void
  onConflict?: (file: WorkspaceUploadResult) => Promise<boolean>
}

export interface WorkspaceFileApi {
  uploadWorkspaceFile?: (
    deviceId: string,
    workspacePath: string,
    parentPath: string,
    file: File,
    options?: WorkspaceUploadOptions
  ) => Promise<WorkspaceUploadResult>

  listWorkspaceEntries: (deviceId: string, path: string, workspacePath?: string) => Promise<WorkspaceTreeResponse>
  searchWorkspaceEntries?: (
    deviceId: string,
    root: string,
    query: string,
    cancellationToken?: string
  ) => Promise<import('./api').RuntimeWorkspaceSearchResponse>
  readWorkspaceTextFile: (deviceId: string, filePath: string, workspacePath?: string) => Promise<WorkspaceTextFileResponse>
  writeWorkspaceTextFile?: (
    deviceId: string,
    filePath: string,
    content: string,
    expectedRevision: string,
    workspacePath?: string
  ) => Promise<WorkspaceTextFileResponse>
  createWorkspaceTextFile?: (
    deviceId: string,
    parentPath: string,
    name: string,
    content?: string,
    workspacePath?: string
  ) => Promise<WorkspaceTextFileResponse>
  createWorkspaceDirectory?: (
    deviceId: string,
    parentPath: string,
    name: string,
    workspacePath?: string
  ) => Promise<WorkspaceFileEntry>
  renameWorkspaceEntry?: (
    deviceId: string,
    parentPath: string,
    name: string,
    newName: string,
    workspacePath?: string
  ) => Promise<WorkspaceFileEntry>
  deleteWorkspaceEntry?: (
    deviceId: string,
    parentPath: string,
    name: string,
    recursive?: boolean,
    workspacePath?: string
  ) => Promise<void>
  readWorkspaceFileChunk?: (
    deviceId: string,
    filePath: string,
    offset: number,
    expectedRevision?: string,
    workspacePath?: string
  ) => Promise<WorkspaceFileChunkResponse>
}

export interface WorkspaceTarget {
  deviceId: string
  path: string
  source: 'project' | 'runtime'
  taskId?: string | null
  workspaceSource?: 'local' | 'remote' | string | null
}

/** In-memory editor ownership; it never stores or serializes file contents. */
export interface WorkspaceFileEditorGuard {
  owner: object
  deviceId?: string
  dirty: boolean
  navigate: (action: () => void) => void
}
export interface WorkspaceFileEditorNavigation {
  dirty: boolean
  register: (guard: WorkspaceFileEditorGuard) => () => void
  request: (action: () => void) => void
}

export interface WorkspaceFileOpenOptions {
  generatedIn?: { deviceId: string; workspacePath: string }
  sourceRevision?: string
  lineStart?: number
  lineEnd?: number
  isDirectory?: boolean
  previewHtml?: boolean
}

export interface WorkspaceFileOpenRequest extends WorkspaceFileOpenOptions {
  id: number
  path: string
  /** Proposed editor target; it is committed only after the dirty guard allows it. */
  target?: WorkspaceTarget
  /** Captured before asynchronous path discovery; rejects superseded owners and accounts. */
  isCurrent?: () => boolean
}

export interface CodeCommentContext {
  id: string
  filePath: string
  fileName: string
  startLine: number
  endLine: number
  selectedText: string
  comment: string
  fileRevision?: string
  sourceRevision?: string
  createdAt: string
}

/** Client-only feedback that has not yet been added to a conversation draft. */
export interface WorkspaceFileCommentDraft {
  sourceRevision?: string
  filePath: string
  fileName: string
  revision: string
  sourceContent: string
  targetKey: string
  selectedText: string
  startLine: number
  endLine: number
  comment: string
}

export interface WorkspaceFileCommentController {
  draft: WorkspaceFileCommentDraft | null
  capacityExceeded: boolean
  setDraft: (draft: WorkspaceFileCommentDraft | null) => boolean
  isCurrent: () => boolean
}
