// Keep the external entrypoint limited to the installed viewer definitions and
// the workspace panel's own text types. The desktop contract test checks parity.
const markdown = ['md', 'markdown'];
const code = [
  'txt', 'json', 'js', 'mjs', 'cjs', 'css', 'java', 'py', 'html', 'htm', 'jsx',
  'ts', 'tsx', 'xml', 'log', 'vue', 'yaml', 'yml', 'ini', 'sh', 'bash', 'sql',
  'go', 'rs', 'php', 'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'diff', 'patch',
  'bundle', 'bdl', 'jsonc', 'json5', 'ipynb', 'toml', 'proto', 'hcl', 'tex',
  'gv', 'http', 'react', 'rb', 'swift', 'kt', 'zsh', 'svg', 'm3u8',
];
const documents = [
  'gif', 'jpg', 'jpeg', 'bmp', 'tiff', 'tif', 'png', 'webp', 'avif', 'ico',
  'heic', 'heif', 'jxl', 'mp4', 'webm', 'mp3', 'mpeg', 'wav', 'ogg', 'oga',
  'opus', 'm4a', 'aac', 'flac', 'weba', 'midi', 'mid', 'pdf',
  'docx', 'docm', 'dotx', 'dotm', 'doc', 'dot', 'rtf', 'odt', 'odp',
  'xlsx', 'xltx', 'xlsm', 'xlsb', 'xls', 'xlt', 'xltm', 'csv', 'ods', 'fods',
  'numbers', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm', 'ofd',
  'dxf', 'dwg', 'dwf', 'dwfx', 'xps', 'glb', 'gltf', 'obj', 'stl', 'ply',
  'fbx', 'dae', '3ds', '3mf', 'amf', 'usd', 'usda', 'usdc', 'usdz',
  'kmz', 'step', 'stp', 'iges', 'igs', 'ifc', '3dm', 'brep', 'pcd',
  'wrl', 'vrml', 'xyz', 'vtk', 'vtp', 'excalidraw', 'drawio', 'dio',
  'mermaid', 'mmd', 'plantuml', 'puml', 'xmind', 'geojson', 'kml', 'gpx',
  'shp', 'typ', 'typst', 'zip', 'zipx', '7z', 'rar', 'tar', 'gz', 'gzip',
  'tgz', 'bz2', 'bzip2', 'tbz', 'tbz2', 'xz', 'txz', 'lzma', 'zst', 'tzst',
  'cab', 'ar', 'cpio', 'iso', 'xar', 'lha', 'lzh', 'jar', 'war', 'ear',
  'apk', 'cbz', 'cbr', 'ttf', 'otf', 'woff', 'woff2', 'psd', 'ai', 'eps',
  'sqlite', 'wasm', 'parquet', 'avro', 'webarchive', 'olb', 'dra', 'gds',
  'oas', 'oasis',
];
const markdownSet = new Set(markdown);
const codeSet = new Set(code);
const documentSet = new Set(documents);
const mimeTypes = new Map(Object.entries({
  gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', bmp: 'image/bmp',
  tiff: 'image/tiff', tif: 'image/tiff', png: 'image/png', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/x-icon', heic: 'image/heic', heif: 'image/heif',
  jxl: 'image/jxl', pdf: 'application/pdf', csv: 'text/csv',
  mp4: 'video/mp4', webm: 'video/webm', weba: 'audio/webm', mp3: 'audio/mpeg',
  mpeg: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/opus', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  mid: 'audio/midi', midi: 'audio/midi',
}));

export const WORKSPACE_EXTERNAL_FILE_EXTENSIONS = Object.freeze(
  [...markdown, ...code, ...documents].sort(),
);

export const WORKSPACE_EXTERNAL_FILE_TEXT_MAX_BYTES = 512 * 1024;

export function workspaceExternalFileExtension(path) {
  const leaf = typeof path === 'string' ? path.split(/[\\/]/).at(-1) : '';
  const dot = leaf.lastIndexOf('.');
  return dot >= 0 ? leaf.slice(dot + 1).toLowerCase() : '';
}

export function workspaceExternalFileFormat(path) {
  const extension = workspaceExternalFileExtension(path);
  if (markdownSet.has(extension)) return {
    extension, kind: 'text', preview: 'markdown', mimeType: 'text/markdown',
  };
  // HTML, SVG, and playlists are source text at this untrusted entrypoint.
  if (codeSet.has(extension)) return {
    extension, kind: 'text', preview: 'source', mimeType: 'text/plain',
  };
  if (documentSet.has(extension)) return {
    extension, kind: 'binary', preview: 'document',
    mimeType: mimeTypes.get(extension) ?? 'application/octet-stream',
  };
  return null;
}
