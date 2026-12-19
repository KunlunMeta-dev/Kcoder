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

export const MAX_HTML_PREVIEW_BYTES = 32 * 1024 * 1024;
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
  // Read active formats as UTF-8. Only the isolated renderer may present their contents.
  if (codeSet.has(extension)) return {
    extension, kind: 'text', preview: 'source', mimeType: 'text/plain',
  };
  if (documentSet.has(extension)) return {
    extension, kind: 'binary', preview: 'document',
    mimeType: mimeTypes.get(extension) ?? 'application/octet-stream',
  };
  return null;
}

// Only relative media descendants of an opened HTML file can be resolved.
// Decode individual URL segments once, rejecting encoded separators and device paths.
export function htmlMediaReference(source) {
  if (typeof source !== 'string' || !source || source.length > 2048) return null;
  const path = source.trim().split(/[?#]/, 1)[0].replaceAll('\\', '/');
  if (!path || path.startsWith('/')) return null;
  const parts = [];
  for (const raw of path.split('/')) {
    if (raw === '.') continue;
    let part;
    try { part = decodeURIComponent(raw); } catch { return null; }
    if (!part || part.startsWith('.') || /[ .]$/.test(part) ||
        /[\u0000-\u001f\u007f<>:"|?*\\/]/u.test(part) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/iu.test(part)) return null;
    parts.push(part);
  }
  const relative = parts.join('/');
  const extension = workspaceExternalFileExtension(relative);
  // SVG is an image resource here. Never insert its markup into the document.
  const mimeType = extension === 'svg' ? 'image/svg+xml' : mimeTypes.get(extension);
  return mimeType && /^(?:audio|video|image)\//.test(mimeType) ? { relative, mimeType } : null;
}

// These two functions are also embedded into the fixed sandbox runtime.
// Keep URL discovery and replacement identical in both preview modes.
export function mapHtmlMediaValue(attribute, value, resolve) {
  if (attribute === 'style') {
    if (!/\burl\(/i.test(value)) return value;
    // Match literal CSS URLs, skipping comments and quoted content.
    return value.replace(/\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"'()]+))\s*\)/gi,
      (match, double, single, bare) => {
        const source = double ?? single ?? bare;
        if (!source || source.startsWith('#')) return match;
        const url = resolve(source);
        return url === source ? match : 'url("' + (url || '') + '")';
      });
  }
  if (attribute !== 'srcset') return resolve(value);
  // A comma inside a URL (in particular data:...) is not a separator.
  const candidates = [];
  const urls = /[^\s,]\S*/g;
  let token;
  while ((token = urls.exec(value))) {
    let descriptor = '';
    if (!token[0].endsWith(',')) {
      const end = value.indexOf(',', urls.lastIndex);
      descriptor = value.slice(urls.lastIndex, end < 0 ? value.length : end).trim();
      urls.lastIndex = end < 0 ? value.length : end + 1;
      if (descriptor && !/^(?:\d+w|(?:\d+|\d*\.\d+)x)$/.test(descriptor)) continue;
    }
    let length = token[0].length;
    while (token[0][length - 1] === ',') length--;
    const url = resolve(token[0].slice(0, length));
    if (url) candidates.push(descriptor ? url + ' ' + descriptor : url);
  }
  return candidates.join(', ');
}

export function rewriteHtmlMedia(root, resolve) {
  const selector = 'img,video,audio,picture > source,video > source,audio > source,style,[style]';
  for (const element of root.querySelectorAll(selector)) {
    const tag = element.localName;
    const rewrite = (attribute, image) => {
      const css = attribute === 'style' && tag === 'style';
      const value = css ? element.textContent : element.getAttribute(attribute);
      if (!value) return;
      const mapped = mapHtmlMediaValue(attribute, value, source =>
        /^\s*data:/i.test(source) ? source : resolve(source, image));
      if (value === mapped) return;
      if (css) element.textContent = mapped;
      else if (mapped) element.setAttribute(attribute, mapped);
      else element.removeAttribute(attribute);
    };
    if (tag === 'img' || tag === 'audio' || tag === 'video') rewrite('src', tag === 'img');
    if (tag === 'video') rewrite('poster', true);
    if (tag === 'img' || (tag === 'source' && element.parentElement?.localName === 'picture')) rewrite('srcset', true);
    if (tag === 'source' && ['audio', 'video'].includes(element.parentElement?.localName)) rewrite('src', false);
    if (tag === 'style' || element.hasAttribute('style')) rewrite('style', true);
  }
}
