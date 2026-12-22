import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const blockBytes = 64 * 1024;

export async function importWikiDocx(request, libraryId, fixture, bytes) {
  assert.equal(bytes.length, fixture.bytes);
  assert.equal(sha256(bytes), fixture.sha256);
  const started = performance.now();
  const upload = await request('attachment/upload/start', {
    filename: '合成归档核验.docx', size: bytes.length,
  });
  for (let offset = 0; offset < bytes.length; offset += blockBytes) {
    await request('attachment/upload/chunk', {
      upload_id: upload.upload_id, index: offset / blockBytes,
      content_base64: bytes.subarray(offset, offset + blockBytes).toString('base64'),
    });
  }
  const attachment = await request('attachment/upload/finish', { upload_id: upload.upload_id });
  const importedAt = performance.now();
  const source = await request('knowledge/source/importAttachment', {
    libraryId, idempotencyKey: 'fast-docx-source', title: '合成归档核验.docx',
    attachmentPath: attachment.path,
  }, 45000);
  const parsedAt = performance.now();
  const scope = { libraryId, sourceId: source.sourceId, revisionId: source.revisionId };
  return {
    scope,
    ...(await readWikiDocx(request, scope, fixture)),
    uploadMs: Math.round(importedAt - started),
    importMs: Math.round(parsedAt - importedAt),
  };
}

export async function readWikiDocx(request, scope, fixture) {
  const chunks = [];
  let extraction;
  let afterChunk = 0;
  for (let page = 0; page < 16; page++) {
    const result = await request('knowledge/source/read', { ...scope, afterChunk, limit: 4 });
    extraction ??= result.extraction;
    for (const item of result.items) {
      assert.equal(item.ordinal, chunks.length + 1);
      chunks.push(item.text);
    }
    if (result.nextAfterChunk == null) break;
    assert.ok(result.nextAfterChunk === chunks.length && result.nextAfterChunk > afterChunk);
    assert.ok(page < 15, 'Source chunk range did not settle');
    afterChunk = result.nextAfterChunk;
  }
  const body = chunks.join('');
  const markers = [fixture.title, fixture.sections[0], fixture.caption, fixture.sections[1],
    ...fixture.rows.flat(), fixture.sections[2], fixture.tail];
  let offset = 0;
  for (const marker of markers) {
    const index = body.indexOf(marker, offset);
    assert.ok(index >= 0, 'An expected source element is missing or out of order');
    offset = index + marker.length;
  }
  const table = body.slice(body.indexOf(fixture.sections[1]), body.indexOf(fixture.sections[2]));
  assert.ok(table.includes('\t'), 'The original table cell boundaries are absent');
  assert.ok(!body.includes(fixture.imageOnly), 'Image-only fixture marker unexpectedly entered textual extraction');
  assert.equal(extraction?.format, 'docx');
  assert.ok(extraction.warnings.includes('docx_body_only'));
  assert.equal(extraction.textBytes, Buffer.byteLength(body));
  return {
    chunks, extractedTextBytes: extraction.textBytes, extractedTextSha256: sha256(body),
    sourceStructure: { title: true, sectionOrder: true, caption: true, tableCellBoundaries: true,
      tableRows: fixture.rows.length, tail: true, imageOnlyTextInBody: false },
    warnings: extraction.warnings,
  };
}

export async function verifyWikiDocxOriginal(request, scope, fixture) {
  const artifact = await request('knowledge/source/original/export', scope);
  const hash = createHash('sha256');
  let offset = 0;
  assert.equal(artifact.size, fixture.bytes);
  assert.equal(artifact.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  try {
    while (offset < artifact.size) {
      const read = await request('knowledge/export/read', { attachmentPath: artifact.path, offset });
      const block = Buffer.from(read.contentBase64, 'base64');
      assert.ok(block.length > 0 && read.nextOffset === offset + block.length && read.nextOffset <= artifact.size);
      hash.update(block);
      offset = read.nextOffset;
    }
    const downloaded = hash.digest('hex');
    assert.equal(downloaded, fixture.sha256);
    return { bytes: offset, sha256: downloaded, originalImagesRetained: fixture.embeddedImages };
  } finally {
    await request('attachment/delete', { path: artifact.path });
  }
}

export function wikiDocxArticleStructure(markdown, fixture) {
  const headings = markdown.split('\n').filter(line => /^#{1,6}\s+/.test(line));
  const table = markdown.split('\n').filter(line => /^\s*\|.*\|\s*$/.test(line));
  function rowMatches(values) {
    return table.some(line => {
      const cells = line.trim().slice(1, -1).split('|').map(cell => cell.trim());
      return values.length === cells.length && values.every((value, index) => cells[index] === value);
    });
  }
  return {
    chineseHeading: headings.some(heading => /[\p{Script=Han}]/u.test(heading)),
    sectionHeadings: headings.length,
    tableRowsPreserved: fixture.rows.filter(rowMatches).length,
    tailPreserved: markdown.includes(fixture.tail),
    imageOnlyMarkerInWiki: markdown.includes(fixture.imageOnly),
  };
}
