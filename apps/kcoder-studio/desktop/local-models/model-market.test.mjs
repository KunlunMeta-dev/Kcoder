import assert from 'node:assert/strict';
import test from 'node:test';
import { searchModelMarket } from './model-market.mjs';

function response(json, { link, status = 200 } = {}) {
  return { status, headers: { link }, body: [Buffer.from(JSON.stringify(json))], abort() {} };
}

test('browses public chat GGUF repositories by downloads and retains the filter on the next page', async () => {
  const urls = [];
  const http = { async fetchFollowing(value, options) {
    const url = new URL(value);
    urls.push(url);
    assert.equal(options.allowRedirect(value, 'https://example.invalid/api/models'), false);
    if (url.searchParams.has('cursor')) return response([{ id: 'team/Next-GGUF', downloads: 2 }]);
    return response([
      { id: 'team/Low-GGUF', downloads: 3 },
      { id: 'team/High-GGUF', downloads: 8, pipeline_tag: 'image-text-to-text' },
      { id: 'team/Private-GGUF', private: true, downloads: 99 },
      { id: 'team/Gated-GGUF', gated: 'manual', downloads: 99 },
      { id: 'team/Voice-GGUF', pipeline_tag: 'text-to-speech', downloads: 99 },
      { id: 'team/Disabled-GGUF', disabled: true, downloads: 99 },
      { id: 'team/../other', downloads: 99 },
    ], { link: '<https://huggingface.co/api/models?cursor=next%2Bpage>; rel="next"' });
  } };
  const first = await searchModelMarket({ http, query: ' Qwen & vision ' });
  assert.deepEqual(first.entries, [{ repo: 'team/High-GGUF', downloads: 8 }, { repo: 'team/Low-GGUF', downloads: 3 }]);
  assert.equal(first.source, 'huggingface');
  assert.ok(first.next);
  await assert.rejects(searchModelMarket({ http, query: 'different', page: first.next }), { code: 'LOCAL_MODEL_INVALID_REQUEST' });
  const more = await searchModelMarket({ http, query: 'Qwen & vision', page: first.next });
  assert.deepEqual(more.entries, [{ repo: 'team/Next-GGUF', downloads: 2 }]);
  assert.equal(more.next, null);
  assert.equal(urls.length, 2);
  for (const url of urls) {
    assert.equal(url.origin, 'https://huggingface.co');
    assert.equal(url.searchParams.get('filter'), 'gguf');
    assert.equal(url.searchParams.get('gated'), 'false');
    assert.equal(url.searchParams.get('sort'), 'downloads');
    assert.equal(url.searchParams.get('direction'), '-1');
    assert.equal(url.searchParams.get('search'), 'Qwen & vision');
  }
  assert.equal(urls[1].searchParams.get('cursor'), 'next+page');
});

test('paginates a mirror fallback without following its upstream or foreign URLs', async () => {
  const hosts = [];
  const http = { async fetchFollowing(value) {
    const url = new URL(value);
    hosts.push(url.hostname);
    assert.equal(url.searchParams.has('search'), false);
    if (url.hostname === 'huggingface.co') return response(null, { status: 503 });
    if (url.searchParams.get('cursor') === 'mirror-page') {
      return response([{ id: 'team/Next-GGUF', downloads: 2 }], { link: '<https://example.invalid/api/models?cursor=private>; rel="next"' });
    }
    return response([{ id: 'team/Mirror-GGUF', downloads: 9 }], { link: '<https://huggingface.co/api/models?cursor=mirror-page>; rel="next"' });
  } };
  const result = await searchModelMarket({ http, query: '' });
  assert.equal(result.source, 'hf-mirror');
  assert.deepEqual(result.entries, [{ repo: 'team/Mirror-GGUF', downloads: 9 }]);
  assert.ok(result.next);
  const more = await searchModelMarket({ http, query: '', page: result.next });
  assert.deepEqual(hosts, ['huggingface.co', 'hf-mirror.com', 'hf-mirror.com']);
  assert.equal(more.next, null);
  assert.deepEqual(more.entries, [{ repo: 'team/Next-GGUF', downloads: 2 }]);
});
