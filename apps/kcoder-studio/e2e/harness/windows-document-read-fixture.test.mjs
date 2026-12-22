import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectDocumentRead, windowsDocumentReadCases } from './windows-document-read-fixture.mjs';

const output = [
  'Showing lines 1-8 of 66.',
  'BEGIN_合同_001',
  '| MERGED_AB |  | HEADER_C |',
  '| --- | --- | --- |',
  '| PIPE\\|QA | 多行<br>单元格 | FIRST_C |',
  '| NEST_BEFORE | \\| INNER_X \\| INNER_Y \\| | NEST_AFTER |',
  'BODY_AFTER_TABLE',
  'offset=9 to continue.',
].join('\n');
const inspect = content => inspectDocumentRead('docx-header', { content, tool_call_id: 'selected' }, []);

test('document read distinguishes a shifted Word header from an empty continuation cell', () => {
  const current = inspect(output);
  assert.equal(current.passed, true);
  assert.equal(current.separator, 3);
  const shifted = inspect(output.replace('|  |', '|').replace('| --- | --- | --- |', '| --- | --- |'));
  assert.equal(shifted.passed, false);
  assert.equal(shifted.dataRow, true);
  assert.equal(shifted.separator, 2);
  assert.deepEqual(shifted.missing, [2, 3]);
  assert.deepEqual(shifted.unexpected, [0]);
});

test('document read does not repair broken Markdown or retain unrelated text in evidence', () => {
  assert.equal(inspect(output.replace('PIPE\\|QA', 'PIPE|QA')).passed, false);
  assert.equal(inspect(output.replace('|  |', '| |')).passed, false);
  assert.equal(inspect(output.replace('NEST_BEFORE', 'NEST_AFTER')).passed, false);
  const failed = inspect(output + '\nEXCLUDED_FOOTER synthetic-tail');
  assert.equal(failed.passed, false);
  assert.equal(JSON.stringify(failed).includes('synthetic-tail'), false);
});

test('scan markers and images from an unrelated tool call cannot satisfy a PDF result', () => {
  const tool = { content: 'Page 6: no text layer\nPage 7: no text layer', tool_call_id: 'selected' };
  const other = { role: 'user', content: [
    { type: 'text', text: 'Image observations returned by tool call other;' },
    { type: 'image_url', image_url: { url: 'unrelated' } },
  ] };
  const result = inspectDocumentRead('pdf-scans-tail', tool, [other], () => assert.fail('foreign image decoded'));
  assert.equal(result.passed, false);
  assert.deepEqual(result.images, []);
  assert.equal(inspectDocumentRead('pdf-over', { content: 'at most 20 pages' }, []).passed, true);
  assert.equal(inspectDocumentRead('pdf-over', { content: 'unrelated tool failure' }, []).passed, false);
});

test('the document fixture rejects an unrelated root before accessing files', async () => {
  await assert.rejects(windowsDocumentReadCases({ root: '/unowned/document-read' }), { name: 'AssertionError' });
});
