import { beforeEach, expect, test } from 'vitest'
import i18n from '@/i18n'
import { GatewayRpcError } from '@/kcoder/gatewayRpc'
import { KnowledgeHubUnsupportedError } from '@/kcoder/gatewayKnowledgeHub'
import type { KnowledgeHubConnection } from '@/kcoder/knowledgeHubApi'
import {
  classifyKnowledgeHubFailure,
  knowledgeHubFailureDetails,
  knowledgeHubFailureText,
} from './knowledgeHubErrors'
import {
  mergeDocumentStatuses,
  STATUS_POLL_FAST_MS,
  STATUS_POLL_MAX_MS,
  STATUS_POLL_SLOW_MS,
  statusPollDelay,
  statusPollIds,
} from './knowledgeHubPolling'
import { compareKnowledgeHubScope } from './knowledgeHubScope'
import {
  applyKnowledgeHubConnectionChange,
  pickKnowledgeHubConnection,
} from './useKnowledgeHubConnections'
import { clampTopK, isUnencryptedAddress, normalizeServerAddress, searchTopKLimit } from './knowledgeHubFormat'
import { importUrlIssue, MAX_IMPORT_URL_BYTES } from './knowledgeHubWrite'

const hubError = (code: string, extra: Record<string, unknown> = {}) =>
  new GatewayRpcError('knowledge hub failure', -32040, {
    knowledgeHubError: { code, message: 'adapter message', retryable: false, ...extra },
  })

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

test('URL import checks raw and escaped byte lengths and leaves allowlisting to the server', () => {
  const prefix = 'https://example.test/file?q='
  expect(importUrlIssue(prefix + 'a'.repeat(MAX_IMPORT_URL_BYTES - prefix.length))).toBeNull()
  expect(importUrlIssue(prefix + 'a'.repeat(MAX_IMPORT_URL_BYTES + 1 - prefix.length))).toBe('urlTooLong')
  expect(importUrlIssue(prefix + '中'.repeat(300))).toBe('urlTooLong')
  expect(importUrlIssue('http://127.0.0.1:18088/file')).toBeNull()
  expect(importUrlIssue('https://@example.test/file')).toBe('urlInvalid')
  expect(importUrlIssue('ftp://example.test/file')).toBe('urlInvalid')
})

test('login failures map to one line per class, naming the runtime target when unreachable', () => {
  const t = i18n.t.bind(i18n)
  const unreachable = classifyKnowledgeHubFailure(hubError('unreachable', { reason: 'dnsFailed' }))
  expect(unreachable.kind).toBe('unreachable')
  expect(knowledgeHubFailureText(t, unreachable, { target: 'SSH 主机' })).toContain('「SSH 主机」')
  expect(classifyKnowledgeHubFailure(hubError('invalidCredentials')).kind).toBe('invalidCredentials')
  expect(classifyKnowledgeHubFailure(hubError('invalidCredentials', { reason: 'accountDisabled' })).kind).toBe(
    'accountDisabled'
  )
  expect(classifyKnowledgeHubFailure(hubError('tlsUntrusted')).kind).toBe('tlsUntrusted')
  expect(classifyKnowledgeHubFailure(hubError('unsupported', { reason: 'unsupportedServer' })).kind).toBe(
    'unsupportedServer'
  )
  expect(classifyKnowledgeHubFailure(hubError('incompatibleResponse')).kind).toBe('serverError')
  expect(classifyKnowledgeHubFailure(hubError('invalidRequest', { reason: 'httpsRequired' })).kind).toBe(
    'httpsRequired'
  )
  expect(classifyKnowledgeHubFailure(hubError('conflict', { reason: 'differentAccount' })).kind).toBe(
    'differentAccount'
  )
  const locked = classifyKnowledgeHubFailure(
    hubError('rateLimited', { reason: 'accountLocked', retryAfterSecs: 600 })
  )
  expect(knowledgeHubFailureText(t, locked)).toContain('10 分钟')
  expect(classifyKnowledgeHubFailure(new KnowledgeHubUnsupportedError()).kind).toBe('unsupported')
  expect(classifyKnowledgeHubFailure(new Error('socket closed')).kind).toBe('unknown')
})

test('diagnostics stay in details and never include request params', () => {
  const failure = classifyKnowledgeHubFailure(
    hubError('serverError', { requestId: 'req-1', upstreamCode: 'internal', reason: 'boom' })
  )
  const rows = Object.fromEntries(knowledgeHubFailureDetails(failure, '1.4.0'))
  expect(rows).toMatchObject({ requestId: 'req-1', serverVersion: '1.4.0', upstreamCode: 'internal' })
  expect(rows.code).toBe('serverError (boom)')
})

test('status polling is 2s for two minutes, then 10s, and stops after the bounded window', () => {
  expect(statusPollDelay(0)).toBe(STATUS_POLL_FAST_MS)
  expect(statusPollDelay(119_999)).toBe(STATUS_POLL_FAST_MS)
  expect(statusPollDelay(120_000)).toBe(STATUS_POLL_SLOW_MS)
  expect(statusPollDelay(STATUS_POLL_MAX_MS)).toBeNull()
  let elapsed = 0
  let polls = 0
  for (let delay = statusPollDelay(elapsed); delay !== null; delay = statusPollDelay(elapsed)) {
    elapsed += delay
    polls += 1
  }
  // 60 fast polls plus ~168 slow polls: the total number of requests is bounded.
  expect(polls).toBeLessThan(250)
})

test('a poll asks for at most 50 non-terminal IDs and rotates through larger sets', () => {
  const documents = Array.from({ length: 120 }, (_, index) => ({
    id: `doc-${index}`,
    status: index % 2 === 0 ? ('processing' as const) : ('ready' as const),
  }))
  const first = statusPollIds(documents, 100, 0)
  expect(first).toHaveLength(50)
  expect(first.every(id => Number(id.slice(4)) % 2 === 0)).toBe(true)
  expect(statusPollIds(documents, 20, 0)).toHaveLength(20)
  const seen = new Set([...statusPollIds(documents, 50, 0), ...statusPollIds(documents, 50, 1)])
  expect(seen.size).toBe(60)
  expect(statusPollIds([{ id: 'a', status: 'unknown' }, { id: 'b', status: 'failed' }], 50)).toEqual([])
})

test('status batches update rows and drop documents the server no longer has', () => {
  const base = {
    kbId: 'kb',
    workspaceId: 'w',
    title: 't',
    sourceType: 'file',
    classification: 0,
    createdAt: '',
    chunkCount: 0,
    updatedAt: '1',
  }
  const merged = mergeDocumentStatuses(
    [
      { ...base, id: 'a', status: 'processing' },
      { ...base, id: 'b', status: 'queued' },
    ],
    [{ id: 'a', status: 'ready', chunkCount: 4, updatedAt: '2' }],
    ['b']
  )
  expect(merged).toEqual([expect.objectContaining({ id: 'a', status: 'ready', chunkCount: 4 })])
})

test('results from another connection, workspace or revision are not current', () => {
  const view = { serverId: 's', connectionId: 'c1', workspaceId: 'w1', revision: 3 }
  expect(compareKnowledgeHubScope(view, { connectionId: 'c1', workspaceId: 'w1', connectionRevision: 3 })).toBe(
    'current'
  )
  expect(compareKnowledgeHubScope(view, { connectionId: 'c2', workspaceId: 'w1', connectionRevision: 3 })).toBe(
    'stale'
  )
  expect(compareKnowledgeHubScope(view, { connectionId: 'c1', workspaceId: 'w2', connectionRevision: 3 })).toBe(
    'stale'
  )
  expect(compareKnowledgeHubScope(view, { connectionId: 'c1', workspaceId: 'w1', connectionRevision: 2 })).toBe(
    'stale'
  )
  expect(compareKnowledgeHubScope(view, { connectionId: 'c1', workspaceId: 'w1', connectionRevision: 4 })).toBe(
    'ahead'
  )
})

const connection = (id: string, revision: number, state: KnowledgeHubConnection['state'] = 'active') =>
  ({
    connectionId: id,
    revision,
    state,
    adapter: 'kunlun-kb',
    baseUrl: 'http://127.0.0.1:18080',
    createdAtMs: 1,
    displayName: id,
    insecureTransport: false,
    principal: { displayName: 'Admin', login: 'admin', role: 'admin', userId: 'u1' },
    serverIdentity: { apiVersion: 'v1', product: 'Kunlun KB', version: '1.0' },
    tokenStorage: 'file',
    workspaces: [],
  }) satisfies KnowledgeHubConnection

test('connection notifications never replace a newer projection', () => {
  const current = [connection('c1', 5)]
  expect(
    applyKnowledgeHubConnectionChange(current, {
      connectionId: 'c1',
      change: 'updated',
      connection: connection('c1', 4, 'reloginRequired'),
    })
  ).toBe(current)
  expect(
    applyKnowledgeHubConnectionChange(current, {
      connectionId: 'c1',
      change: 'updated',
      connection: connection('c1', 6, 'reloginRequired'),
    })[0].state
  ).toBe('reloginRequired')
  expect(applyKnowledgeHubConnectionChange(current, { connectionId: 'c1', change: 'removed', connection: null })).toEqual(
    []
  )
})

test('signed-out connections never open the workspace; the remembered open one wins', () => {
  const list = [connection('a', 1, 'signedOut'), connection('b', 1, 'reloginRequired'), connection('c', 1)]
  expect(pickKnowledgeHubConnection(list, 'b')?.connectionId).toBe('b')
  expect(pickKnowledgeHubConnection(list, 'a')?.connectionId).toBe('c')
  expect(pickKnowledgeHubConnection([connection('a', 1, 'signedOut')], 'a')).toBeNull()
})

test('address helpers add HTTPS by default and warn only for non-loopback HTTP', () => {
  expect(normalizeServerAddress(' kb.example.com ')).toBe('https://kb.example.com')
  expect(normalizeServerAddress('http://10.0.0.2:8080')).toBe('http://10.0.0.2:8080')
  expect(isUnencryptedAddress('http://127.0.0.1:18080')).toBe(false)
  expect(isUnencryptedAddress('http://localhost:8080')).toBe(false)
  expect(isUnencryptedAddress('http://192.168.1.20')).toBe(true)
  expect(isUnencryptedAddress('https://192.168.1.20')).toBe(false)
})

test('retrieval tests never ask for more than 30 hits', () => {
  expect(searchTopKLimit(null)).toBe(30)
  expect(searchTopKLimit({ limits: { maxSearchTopK: 50 } } as never)).toBe(30)
  expect(searchTopKLimit({ limits: { maxSearchTopK: 12 } } as never)).toBe(12)
  expect(clampTopK(99, 30)).toBe(30)
  expect(clampTopK(0, 30)).toBe(1)
})
