import engineeringRenderers from '@file-viewer/preset-engineering'
import officeRenderers from '@file-viewer/preset-office'
import liteRenderers from '@file-viewer/preset-lite'
import { useApplicationColorScheme } from '@/hooks/useApplicationColorScheme'
import { memo, useMemo } from 'react'
import { WorkspaceXMindPreview } from './WorkspaceXMindPreview'
import { WorkspaceDocumentViewer } from './WorkspaceDocumentViewer'

const FILE_VIEWER_TYPE_BY_MIME: Record<string, string> = {
  'application/epub+zip': 'epub',
  'application/msword': 'doc',
  'application/pdf': 'pdf',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/zip': 'zip',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/svg+xml': 'svg',
  'image/tiff': 'tiff',
  'image/webp': 'webp',
  'text/csv': 'csv',
}

function fileViewerTypeFromMime(mimeType: string): string | undefined {
  return FILE_VIEWER_TYPE_BY_MIME[mimeType.split(';', 1)[0].trim().toLowerCase()]
}

const WORKSPACE_FILE_VIEWER_OPTIONS = {
  preset: [officeRenderers, liteRenderers, engineeringRenderers],
  spreadsheet: { worker: false },
}

export const WorkspaceBinaryFilePreview = memo(function WorkspaceBinaryFilePreview({
  file,
  onSettled,
}: {
  file: { path: string; name: string; size: number; file: File }
  onSettled?: (ready: boolean) => void
}) {
  const theme = useApplicationColorScheme()
  const options = useMemo(() => ({ ...WORKSPACE_FILE_VIEWER_OPTIONS, theme }), [theme])
  if (/\.xmind$/i.test(file.name)) {
    return (
      <WorkspaceXMindPreview key={`${file.path}:${file.size}`} file={file.file} name={file.name} onSettled={onSettled} />
    )
  }

  return (
    <section
      data-testid="workspace-binary-file-preview"
      className="min-w-0 flex-1 overflow-hidden bg-background"
    >
      <WorkspaceDocumentViewer
        key={`${file.path}:${file.size}`}
        file={file.file}
        filename={file.name}
        type={fileViewerTypeFromMime(file.file.type)}
        size={file.size}
        options={options}
        onSettled={onSettled}
      />
    </section>
  )
})
