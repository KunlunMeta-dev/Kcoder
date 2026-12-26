import assert from 'node:assert/strict';
import { startApprovalModelFixture } from './approval-model.mjs';

export function assertVerifiedWikiRequests(requests, sources) {
  // The single-batch fixture runs analysis, file writes, delivery and independent verification.
  const files = ['edit', 'read', 'write'];
  assert.deepEqual(
    requests.map(request => (request.tools ?? []).map(tool => tool.function.name).sort()),
    Array.from({ length: sources }, () => [[], files, files, []]).flat(),
    'Only file generation turns may access the three Wiki workspace tools'
  );
}

// Owned protocol fixtures only. Exercise the same file and evidence contracts as
// the worker without treating these scripted verdicts as model quality evidence.
function organizationPlan(inventory) {
  const context = unit => ['heading', 'table_header'].includes(unit.kind);
  const required = inventory.units.filter(unit => !context(unit)).map(unit => unit.id);
  return {
    binding: inventory.binding,
    aspects: inventory.aspects.map(aspect => ({ aspectId: aspect.id, unitIds: required })),
    units: inventory.units.map(unit => ({
      unitId: unit.id,
      disposition: context(unit) ? 'context' : 'required',
      purposeAspectIds: context(unit) ? [] : inventory.aspects.map(aspect => aspect.id),
      reason: context(unit) ? 'Source heading or table context' : '',
    })),
  };
}

function supportReply(input) {
  const placements = input.candidate?.organizationProof?.placements ?? [];
  return {
    sourceCoverage: 'complete',
    units: input.units.map(({ pageId, unit, allowedCitationIndices }) => ({
      pageId, unit, citationIndices: allowedCitationIndices.slice(0, 1),
      verdict: allowedCitationIndices.length ? 'supported' : 'uncertain',
    })),
    ...(input.organizationInventory && {
      organizationUnits: input.organizationInventory.units.map(({ id }) => {
        const placementIndices = placements.flatMap((entry, index) => entry.unitId === id ? [index] : []);
        return { unitId: id, placementIndices, verdict: placementIndices.length ? 'supported' : 'uncertain' };
      }),
    }),
  };
}

function messageText(message) {
  return typeof message.content === 'string'
    ? message.content : message.content.map(block => block.text ?? '').join('');
}

function fileTurn(body, sources, pageForSource) {
  const prompt = body.messages.filter(message => message.role === 'user').map(messageText).join('\n');
  const pageId = prompt.match(/^- ([\w-]+): new topic page$/mu)?.[1];
  const chunkIds = [...prompt.matchAll(/^- sources\/[^\n]+?: chunkId ([^,\n]+),/gmu)].map(match => match[1]);
  const source = sources.get(chunkIds[0]);
  if (!pageId || !source || !chunkIds.every(id => sources.get(id) === source)) {
    throw new Error('Missing owned Wiki page allocation or source binding');
  }
  if (body.messages.some(message => message.role === 'tool')) {
    return { delta: { role: 'assistant', content: 'Draft ready.' }, finishReason: 'stop' };
  }
  const write = (index, path, content) => ({
    index, id: `wiki-write-${index}`, type: 'function',
    function: { name: 'write', arguments: JSON.stringify({ file_path: path, content }) },
  });
  const page = pageForSource?.(source);
  const text = source.chunks.map(chunk => chunk.text).join('\n');
  const review = text.includes('待审核');
  const title = page?.title ?? (review ? '补充协议' : '协议兼容性');
  const citations = chunkIds.map((chunk, index) => `[^c${index + 1}]: chunk ${chunk}`).join('\n');
  const markdown = page?.markdown ?? `# ${title}\n\n${text.trim()}`;
  const draft = `---\npageId: ${pageId}\nkind: concept\ntitle: ${title}\n---\n${markdown}\n\n${citations}\n`;
  const calls = [write(0, `draft/${pageId}.md`, draft)];
  if (review) calls.push(write(1, 'review.md', '# Review\n\n## Blocking\n- 请核对补充资料的适用条件。\n\n## Notes\n'));
  return { delta: { role: 'assistant', tool_calls: calls }, finishReason: 'tool_calls' };
}

export function startWikiModelFixture(context, { pageForSource, responseReady } = {}) {
  const sources = new Map();
  return startApprovalModelFixture(context, {responseSteps:({body})=>{
    if (body.tools?.length) {
      return [fileTurn(body, sources, pageForSource)];
    }
    const message=body.messages.filter(message=>message.role==='user').at(-1);
    const input=JSON.parse(messageText(message));
    let output;
    if (input.repairKind === 'source_support') output = supportReply(input);
    else if (!input.analysis) {
      for (const chunk of input.source?.chunks ?? []) sources.set(chunk.chunkId, input.source);
      output = { summary: '资料说明产品支持协议 A。', queries: [], conflicts: [] };
      if (input.sourceInventory) output.organizationPlan = organizationPlan(input.sourceInventory);
    }
    else {
      const source=input.source, chunk=source.chunks[0];
      const review=chunk.text.includes('待审核');
      const page = pageForSource?.(source);
      output={pages:[{pageId:input.newPageIds[0],expectedRevision:null,kind:'concept',title:page?.title ?? (review?'补充协议':'协议兼容性'),markdown:page?.markdown ?? '# 协议兼容性\n\n产品支持协议 A。\n\n## 依据\n\n保留原始资料以便核对。',citations:[{sourceId:source.sourceId,revisionId:source.revisionId,chunkId:chunk.chunkId,quote:chunk.text}],relatedPageIds:[]}],reviewNotes:review?['请核对补充资料的适用条件。']:[]};
    }
    return [{...(responseReady ? {ready:()=>responseReady(input)} : {}),delta:{role:'assistant',content:JSON.stringify(output)},finishReason:'stop'}];
  }});
}
