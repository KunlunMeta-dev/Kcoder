export interface StudioUpdateInfo {
  currentVersion: string
  version: string
  body?: string
}

export interface StudioUpdateDownloadProgress {
  downloadedBytes: number
  totalBytes: number | null
}

export interface StudioAppUpdateBridge {
  check(): Promise<StudioUpdateInfo | null>
  install(version: string): Promise<{ status: 'scheduled' | 'cancelled' }>
  onProgress(callback: (progress: StudioUpdateDownloadProgress) => void): () => void
}
