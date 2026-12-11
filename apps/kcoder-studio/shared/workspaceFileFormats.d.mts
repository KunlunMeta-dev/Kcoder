export const WORKSPACE_EXTERNAL_FILE_EXTENSIONS: readonly string[];
export const WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES: number;

export function workspaceExternalFileExtension(path: string): string;

export type WorkspaceExternalFileFormat =
  | { extension: string; kind: 'text'; preview: 'markdown' | 'source'; mimeType: string }
  | { extension: string; kind: 'binary'; preview: 'document'; mimeType: string };

export function workspaceExternalFileFormat(path: string): WorkspaceExternalFileFormat | null;
