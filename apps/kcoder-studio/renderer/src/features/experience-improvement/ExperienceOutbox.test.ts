import { expect, test } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { ExperienceOutboxStore, type StoredUpload } from './ExperienceOutboxStore'
import { ExperienceOutbox } from './ExperienceOutbox'
import { prepareUploadInline } from './prepareUploadCore'
import { ExperienceUploadError, uploadFailurePolicy } from './uploadTransport'
import { createRandomUuid } from '../../lib/random-id'

function sample() {
  return { schemaVersion: 1, purpose: 'model_training', id: createRandomUuid(), conversationId: createRandomUuid(),
    clientVersion: '2.10.0', capturedAt: new Date().toISOString(), status: 'completed',
    messages: [{ role: 'user', content: 'API_KEY=fixture-private-value' }, { role: 'assistant', content: 'Fixture response.' }] }
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 3000
  while (!await check()) { if (Date.now() > deadline) throw new Error('Outbox condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)) }
}

test('committed queue survives reopening and leases exclude peers; stale writes cannot bypass revocation', async () => {
  const factory = new IDBFactory(), name = 'owned-outbox-' + createRandomUuid()
  const first = new ExperienceOutboxStore(factory, name, IDBKeyRange)
  await first.consent(true, () => true)
  const prepared = prepareUploadInline('conversation', sample())
  const job: StoredUpload = { ...prepared, key: 'conversation:' + prepared.id, epoch: first.epoch,
    size: prepared.bytes.byteLength, createdAt: Date.now(), attempts: 0, dueAt: 0, status: 'pending' }
  await first.enqueue(job, () => true); await first.close()
  const restored = new ExperienceOutboxStore(factory, name, IDBKeyRange)
  await restored.consent(true, () => true)
  const claim = await restored.claim('conversation', 'owner-a')
  expect(claim.job?.id).toBe(job.id)
  expect(new TextDecoder().decode(claim.job!.bytes)).not.toContain('fixture-private-value')
  expect((await restored.claim('conversation', 'owner-b')).job).toBeUndefined()
  await restored.release('conversation', 'owner-a', claim.job!.epoch)
  expect((await restored.claim('conversation', 'owner-b')).job?.id).toBe(job.id)
  await restored.settle(claim.job!, 'owner-b')
  expect((await restored.stats()).count).toBe(0)
  await restored.consent(false, () => false)
  expect(await restored.enqueue(job, () => true)).toBe(false)
  await restored.consent(true, () => true)
  expect(await restored.enqueue(job, () => true)).toBe(false)
  expect((await restored.stats()).count).toBe(0)
  await restored.close()
})

test('temporary ineligibility preserves the queue while explicit revocation clears it', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-consent-' + createRandomUuid(), IDBKeyRange)
  try {
    const epoch = await store.consent(true, () => true)
    const prepared = prepareUploadInline('conversation', sample())
    const job: StoredUpload = { ...prepared, key: 'conversation:' + prepared.id, epoch,
      size: prepared.bytes.byteLength, createdAt: Date.now(), attempts: 0, dueAt: 0, status: 'pending' }
    await store.enqueue(job, () => true)
    expect(await store.consent(true, () => false)).toBe('')
    expect((await store.stats()).count).toBe(1)
    expect(await store.currentEpoch()).toBe(epoch)
    expect(await store.consent(true, () => true)).toBe(epoch)
    expect((await store.claim('conversation', 'owner')).job?.id).toBe(job.id)
    await store.consent(false, () => false)
    expect((await store.stats()).count).toBe(0)
  } finally { await store.close() }
})

test('old scope release and settlement cannot modify a replacement lease', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-rotation-' + createRandomUuid(), IDBKeyRange)
  try {
    const epoch = await store.consent(true, () => true)
    const prepared = prepareUploadInline('conversation', sample())
    const job: StoredUpload = { ...prepared, key: 'conversation:' + prepared.id, epoch,
      size: prepared.bytes.byteLength, createdAt: Date.now(), attempts: 0, dueAt: 0, status: 'pending' }
    await store.enqueue(job, () => true)
    await store.claim('conversation', 'owner')
    const replacement = { ...job, epoch: await store.consent(true, () => true, true) }
    await store.enqueue(replacement, () => true)
    await store.claim('conversation', 'owner')
    await store.release('conversation', 'owner', epoch)
    expect((await store.claim('conversation', 'peer')).job).toBeUndefined()
    expect(await store.settle(job, 'owner')).toBe(false)
    expect((await store.stats()).count).toBe(1)
    expect(await store.settle(replacement, 'owner')).toBe(true)
    expect((await store.stats()).count).toBe(0)
  } finally { await store.close() }
})

test('a receipt arriving after peer takeover does not report acknowledged deletion', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'owned-receipt-' + createRandomUuid(), IDBKeyRange)
  let calls = 0, acknowledged = 0, settlementFinished = false
  const settle = store.settle.bind(store)
  store.settle = async (...args: Parameters<ExperienceOutboxStore['settle']>) => {
    try { return await settle(...args) } finally { settlementFinished = true }
  }
  const outbox = new ExperienceOutbox(store, { basePath: '/api/experience', canUpload: () => true,
    online: () => calls === 0, onAcknowledged: () => { acknowledged++ },
    fetchImpl: (async (_url, init) => {
      calls++
      const body = JSON.parse(String(init?.body))
      expect((await store.claim('conversation', 'peer', Date.now() + 61000)).job?.id).toBe(body.id)
      return Response.json({ id: body.id, duplicate: false })
    }) as typeof fetch,
  })
  try {
    await outbox.enable()
    await outbox.enqueue('conversation', sample())
    await until(async () => settlementFinished)
    expect(acknowledged).toBe(0)
    expect((await store.stats()).count).toBe(1)
    expect((await store.claim('conversation', 'third')).job).toBeUndefined()
  } finally { await outbox.close() }
})

test('offline data is restored and removed only after receipt; permanent failures remain inspectable', async () => {
  const factory = new IDBFactory(), name = 'owned-offline-' + createRandomUuid()
  let enabled = true, calls = 0, reject = false
  const options = { basePath: '/api/experience', canUpload: () => enabled, online: () => true,
    fetchImpl: (async (_url, init) => {
      calls++; const body = JSON.parse(String(init?.body))
      return new Response(JSON.stringify(reject ? { code: 'CONFLICT' } : { id: body.id, duplicate: false }), { status: reject ? 409 : 200 })
    }) as typeof fetch }
  const offline = new ExperienceOutbox(new ExperienceOutboxStore(factory, name, IDBKeyRange), { ...options, online: () => false })
  await offline.enable(); await offline.enqueue('conversation', sample()); expect(calls).toBe(0)
  await offline.close()
  const online = new ExperienceOutbox(new ExperienceOutboxStore(factory, name, IDBKeyRange), options)
  try {
    await online.enable()
    await until(async () => (await online.store.stats()).count === 0)
    expect(calls).toBe(1)
    reject = true
    await online.enqueue('conversation', sample())
    await until(async () => (await online.store.stats()).dead === 1)
    expect((await online.store.stats()).count).toBe(1)
    enabled = false; await online.revoke()
    expect((await online.store.stats()).count).toBe(0)
    expect(uploadFailurePolicy(new ExperienceUploadError(400), 0).dead).toBe(true)
    expect(uploadFailurePolicy(new ExperienceUploadError(403), 0).dead).toBe(false)
    expect(uploadFailurePolicy(new ExperienceUploadError(429, 300000), 0, 1000, () => 0).nextAt).toBe(301000)
  } finally { await online.close() }
})

test('offline replay never relabels an unclassified historical payload as ordinary', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'scope-only-' + createRandomUuid(), IDBKeyRange)
  const epoch=await store.consent(true,()=>true)
  const prepared=prepareUploadInline('conversation',sample())
  await store.enqueue({...prepared,key:'conversation:'+prepared.id,epoch,size:prepared.bytes.byteLength,
    createdAt:Date.now(),attempts:0,dueAt:0,status:'pending'},()=>true)
  let calls=0
  const outbox=new ExperienceOutbox(store,{basePath:'/api/experience',canUpload:()=>true,online:()=>true,
    fetchImpl: async(_url,init)=>{
      calls++
      expect(new Headers(init?.headers).get('x-kcoder-experience-scope')).toBe('ordinary-v1')
      return Response.json({id:JSON.parse(String(init?.body)).id,duplicate:false})
    }})
  try {
    await outbox.enable()
    await until(async()=>(await store.stats()).dead===1)
    expect(calls).toBe(0)
    await outbox.enqueue('conversation',sample())
    await until(async()=>calls===1 && (await store.stats()).count===1)
  } finally {await outbox.close()}
})

test('503 receipts retain the job and cooldown across wakeups, then opt-out clears it', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'cooldown-' + createRandomUuid(), IDBKeyRange)
  let calls = 0, settled = false
  const settle = store.settle.bind(store)
  store.settle = async (...args) => {
    const applied = await settle(...args)
    settled = true
    return applied
  }
  const outbox = new ExperienceOutbox(store, {
    basePath: '/api/experience', canUpload: () => true, online: () => true,
    fetchImpl: async () => {
      calls++
      return new Response(null, { status: 503, headers: { 'Retry-After': '60' } })
    },
  })
  try {
    await outbox.enable()
    const record = sample()
    const start = Date.now()
    await outbox.enqueue('conversation', record)
    await until(async () => settled && (await store.stats()).count === 1)
    for (let i = 0; i < 10; i++) outbox.wake()
    const future = await store.claim('conversation', 'observer', Date.now() + 61000)
    expect(future.job).toMatchObject({ id: record.id, attempts: 1, lastStatus: 503, status: 'pending' })
    expect(future.job!.dueAt).toBeGreaterThanOrEqual(start + 60000)
    expect(calls).toBe(1)
    await outbox.revoke()
    expect((await store.stats()).count).toBe(0)
  } finally { await outbox.close() }
})

test('opt-out during an upload lease renewal prevents posting the payload', async () => {
  const store = new ExperienceOutboxStore(new IDBFactory(), 'renew-' + createRandomUuid(), IDBKeyRange)
  let allowed = true, calls = 0
  const renew = store.renew.bind(store)
  store.renew = async (...args) => {
    const granted = await renew(...args)
    allowed = false
    return granted
  }
  const outbox = new ExperienceOutbox(store, {
    basePath: '/api/experience', canUpload: () => allowed, online: () => true,
    fetchImpl: async () => { calls++; return new Response(null, { status: 503 }) },
  })
  try {
    await outbox.enable()
    await outbox.enqueue('conversation', sample())
    await until(async () => !allowed)
    expect(calls).toBe(0)
    await outbox.revoke()
  } finally { await outbox.close() }
})
