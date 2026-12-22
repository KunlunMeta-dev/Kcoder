// A bounded one-page ASCII fixture for native PDF extraction checks.
export function fixturePdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET\n`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let source = '%PDF-1.4\n'; const offsets = [0];
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(source)); source += `${index + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(source);
  source += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) source += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return source + `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

// The text SCAN 73 appears only as pixels in the PDF image object.
const scanGlyphs = [
  ['111', '100', '111', '001', '111'], ['111', '100', '100', '100', '111'],
  ['010', '101', '111', '101', '101'], ['101', '111', '111', '111', '101'],
  ['000', '000', '000', '000', '000'], ['111', '001', '010', '010', '010'],
  ['111', '001', '111', '001', '111'],
];

export function fixturePdfWithScanPages(pages) {
  const pixels = Array.from({ length: 5 }, (_, row) =>
    scanGlyphs.map(glyph => glyph[row].replaceAll('0', 'ff').replaceAll('1', '00')).join('ff')
  ).join('');
  const stream = (body, fields = '') => `<< /Length ${Buffer.byteLength(body)} ${fields} >>\nstream\n${body}\nendstream`;
  const pageIds = pages.map((_, index) => 5 + index * 2);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(pixels + '>', '/Type /XObject /Subtype /Image /Width 27 /Height 5 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode'),
  ];
  for (const [index, text] of pages.entries()) {
    if (text !== null && !/^[ A-Za-z0-9_.-]+$/.test(text)) throw Error('Invalid synthetic PDF text');
    const pageId = pageIds[index];
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Image 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`);
    objects.push(stream(text === null ? 'q 540 0 0 100 36 580 cm /Image Do Q' : `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`));
  }
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(`${pdf}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
