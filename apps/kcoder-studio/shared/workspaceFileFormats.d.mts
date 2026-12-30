export const WORKSPACE_EXTERNAL_FILE_EXTENSIONS: readonly string[];
export const MAX_HTML_PREVIEW_BYTES: number;
export const WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES: number;

export function workspaceExternalFileExtension(path: string): string;

export type WorkspaceExternalFileFormat =
  | { extension: string; kind: 'text'; preview: 'markdown' | 'source'; mimeType: string }
  | { extension: string; kind: 'binary'; preview: 'document'; mimeType: string };

export function workspaceExternalFileFormat(path: string): WorkspaceExternalFileFormat | null;
export function htmlMediaReference(source: string): { relative: string; mimeType: string } | null;
export function rewriteHtmlMedia(root: ParentNode, resolve: (source: string, image: boolean) => string): void;
export function mapHtmlMediaValue(attribute: string, value: string, resolve: (source: string) => string): string;
