// Fixed synthetic files only. Keep original tool payloads and image bytes out of the receipt.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const files = {
  'layout.docx': '6f978d4962faa3288439adf74d391f747475f36d3fe4db4a3f15a7fcddd13b50',
  'summary.xlsx': '2544ae332e49c24c29e54472fd232711317e0f56755bbae638bd115b179769fd',
  'columns.pdf': '040814549d1c94938fb2c62700cfcf4fda0aba4b3f31435932e38eeaaa929655',
  'scans.pdf': 'd69c157915e7b830e4cfa6adca040be6473dc26c8e81d38aa590f590c96944ed',
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const header = '| MERGED_AB |  | HEADER_C |';
const shifted = '| MERGED_AB | HEADER_C |';
const row = '| PIPE\\|QA | 多行<br>单元格 | FIRST_C |';
const scans = [[25,51,229],[51,51,204],[76,51,178],[102,51,153],[128,51,128],[153,51,102],[178,51,76]];
const columns = ['LEFT','RIGHT'].flatMap(side => Array.from({ length: 14 }, (_, i) =>
  `Column ${side} row ${String(i).padStart(2,'0')} details summary.`));
const cases = [
  { id: 'docx-header', args: { file_path: 'layout.docx', limit: 8 },
    ordered: ['Showing lines 1-8 of 66.', 'BEGIN_合同_001', header, '| --- | --- | --- |', row,
      '| NEST_BEFORE | \\| INNER_X \\| INNER_Y \\| | NEST_AFTER |', 'BODY_AFTER_TABLE', 'offset=9 to continue.'],
    absent: [shifted, 'EXCLUDED_HEADER', 'EXCLUDED_FOOTER', 'LONG_START_'] },
  { id: 'docx-tail', args: { file_path: 'layout.docx', offset: 65, limit: 2 },
    ordered: ['Showing lines 65-66 of 66.', '_LONG_END', 'END_正文_099'], absent: ['[Continuation:', 'EXCLUDED_FOOTER'] },
  { id: 'xlsx', args: { file_path: 'summary.xlsx' },
    ordered: ['6 formula cell(s)', '2 formula cell(s) have no cached value', 'Showing lines 1-22 of 22.',
      '## Sheet 1: 汇总 & A', 'Used range A1:AA12; 19 non-empty cell(s)', 'A1: 跨列标题 A\\|B',
      'A2: 项目 | B2: 数值 | C2: 公式 | D2: 无缓存', 'A3: Alpha | B3: 31 | C3: 999 | D3: =B3+4 [no cached value]',
      'A4: Beta | B4: 69 | C4: 100 | D4: true | E4: #DIV/0! | F4: a\\|b\\n换行 | G4: 中文🌍 | H4: 2024-02-29T14:30:00 | I4: =IF(B4>1,"","NO") [no cached value]',
      'AA12: FAR_CELL_12', '## Sheet 2: Hide (hidden)', 'Z8: HIDDEN_X_17', '## Sheet 3: DeepHide (hidden)',
      'Z8: VHIDDEN_Y_18', '## Sheet 4: Dashboard', '(no non-empty cells)', '## Sheet 5: Last', 'B2: AFTER_CHART'],
    absent: ['GRAPH_LABEL_NOT_A_CELL', 'GRAPH_TITLE_NOT_A_CELL', 'DASH_NO_CELL', 'C3: 62', '[Continuation:'] },
  { id: 'xlsx-offset', args: { file_path: 'summary.xlsx', offset: 13, limit: 3 },
    ordered: ['Showing lines 13-15 of 22.', '## Sheet 3: DeepHide (hidden)', 'Z8: VHIDDEN_Y_18', 'offset=16 to continue.'],
    absent: ['Z8: HIDDEN_X_17', 'B2: AFTER_CHART'] },
  { id: 'pdf-mixed', args: { file_path: 'columns.pdf', pages: '1-3' },
    ordered: ['--- Page 1 ---', ...columns, 'Page 2: no text layer; rendered at 150 DPI', '--- Page 3 ---',
      'LAST_PAGE_HAS_ENOUGH_TEXT_TO_BE_NONBLANK_20261212'], colors: [[204,178,102]], size: [1240,1754] },
  { id: 'pdf-scans-first', args: { file_path: 'scans.pdf', pages: '1-7' },
    ordered: [1,2,3,4,5].map(n => `Page ${n}: no text layer`).concat('Pages 6-7 were not returned', 'pages="6-7"'),
    colors: scans.slice(0,5), size: [450,450] },
  { id: 'pdf-scans-tail', args: { file_path: 'scans.pdf', pages: '6-7' },
    ordered: ['Page 6: no text layer', 'Page 7: no text layer'], colors: scans.slice(5), size: [450,450] },
  { id: 'pdf-over', args: { file_path: 'columns.pdf', pages: '1-21' }, ordered: ['at most 20 pages'] },
];

export function inspectDocumentRead(id, message, messages, decodePng) {
  const { ordered, absent = [], colors = [], size } = cases.find(sample => sample.id === id);
  const text = message.content;
  assert.equal(typeof text, 'string');
  const evidence = { bytes: Buffer.byteLength(text), textSha256: sha(text), missing: [], unexpected: [], images: [] };
  let cursor = 0;
  for (const [i, marker] of ordered.entries()) {
    const position = text.indexOf(marker, cursor);
    if (position === -1) evidence.missing.push(i);
    else cursor = position + marker.length;
  }
  absent.forEach((marker, i) => { if (text.includes(marker)) evidence.unexpected.push(i); });
  if (id === 'docx-header') {
    evidence.header = text.includes(header) ? header : text.includes(shifted) ? shifted : null;
    evidence.separator = text.includes('| --- | --- | --- |') ? 3 : text.includes('| --- | --- |') ? 2 : null;
    evidence.dataRow = text.includes(row);
  }
  const attributed = messages.filter(item => item.role === 'user' && Array.isArray(item.content) &&
    item.content[0]?.text?.includes(`tool call ${message.tool_call_id};`));
  for (const part of attributed.flatMap(item => item.content).filter(item => item.type === 'image_url')) {
    const url = part.image_url?.url;
    assert.ok(typeof url === 'string' && url.startsWith('data:image/png;base64,'));
    const png = Buffer.from(url.split(',')[1], 'base64');
    assert.ok(png.length >= 24 && png.length < 256 * 1024 && size &&
      png.readUInt32BE(16) === size[0] && png.readUInt32BE(20) === size[1]);
    const { width, height, data } = decodePng(png);
    const pixel = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    evidence.images.push({ width, height, centerRgb: [...data.subarray(pixel, pixel + 3)], sha256: sha(png) });
  }
  evidence.passed = evidence.missing.length === 0 && evidence.unexpected.length === 0 &&
    attributed.length === Number(colors.length > 0) && evidence.images.length === colors.length &&
    evidence.images.every((image, i) => image.width === size[0] && image.height === size[1] &&
      JSON.stringify(image.centerRgb) === JSON.stringify(colors[i]));
  return evidence;
}

async function ordinary(path, limit) {
  const entry = await lstat(path);
  assert.ok(entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1 && entry.size > 0 && entry.size <= limit);
  return readFile(path);
}

export async function windowsDocumentReadCases({ root, workspace, report }) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.KCODER_E2E_ORDINARY_ROOT, root);
  const { PNG } = createRequire(import.meta.url)('pngjs');
  const pdf = join(root, 'app', 'resources', 'bin', 'pdf');
  const manifest = JSON.parse(await ordinary(join(pdf, '.kcoder-pdf.json'), 16 * 1024));
  assert.equal(manifest.platform, 'win64');
  assert.equal(manifest.vendor, 'xpdf');
  assert.equal(manifest.version, '4.06');
  assert.equal(sha(await ordinary(join(pdf, 'pdftotext.exe'), 8 * 1024 * 1024)), manifest.executableSha256);
  assert.equal(sha(await ordinary(join(pdf, 'pdftopng.exe'), 8 * 1024 * 1024)), manifest.renderer.executableSha256);
  report.pdf = { version: manifest.version, text: manifest.executableSha256, images: manifest.renderer.executableSha256 };
  for (const [name, hash] of Object.entries(files)) {
    const bytes = await ordinary(join(root, 'documents', name), 256 * 1024);
    assert.equal(sha(bytes), hash);
    await writeFile(join(workspace, name), bytes, { flag: 'wx' });
  }
  report.inputs = files;
  report.readEvidence = {};
  return cases.map(({ id, args }) => ({
    id, calls: [{ tool: 'read', args: { ...args, file_path: join(workspace, args.file_path) } }],
    checkRead(message, messages) {
      assert.equal(report.readEvidence[id], undefined);
      report.readEvidence[id] = inspectDocumentRead(id, message, messages, PNG.sync.read);
    },
  }));
}
