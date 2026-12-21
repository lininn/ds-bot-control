import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

function createHarness() {
  const home = mkdtempSync(join(tmpdir(), 'dsb-extapi-ephemeral-'))
  const workDir = join(home, 'work')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Investigator', instructions: 'readonly', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }))

  const attachments = fakeAttachments(home)
  const sessions = new Map()
  const agents = new Map()
  const createdSessions = []
  const archivedSessions = []
  const prompted = []
  let nextEph = 1
  let seqCounter = 10

  const ensureSession = (sid) => {
    let s = sessions.get(sid)
    if (!s) {
      const events = []
      s = {
        id: sid,
        seq: 1,
        events,
        snapshotEvents: () => [...events],
        requestHeader: () => ({ config: { provider: 'mock' } }),
        header: { cwd: workDir },
      }
      sessions.set(sid, s)
      agents.set(sid, {
        id: sid,
        session: s,
        status: 'idle',
        cancel() {
          emitSessionEvent(sid, { type: 'turn/end', seq: ++seqCounter, time: Date.now(), data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
        },
      })
    }
    return s
  }

  let ctx
  const emitSessionEvent = (sid, event) => {
    const s = ensureSession(sid)
    s.events.push(event)
    s.seq = Math.max(s.seq, (event.seq ?? 0) + 1)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener(s, event)
    }
  }

  ctx = fakeContext({
    services: { attachments, agents },
  })
  ctx.sessions = { flush: async () => true, rename: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.workspaceRegistry = {
    get: () => undefined,
    resolveByPath: async () => ({ id: 'ws-1' }),
    list: () => [{ id: 'ws-1', path: workDir }],
    archiveSession: async (sid, opts) => {
      archivedSessions.push({ sid, opts })
    },
    unarchiveSession: async () => {},
  }
  ctx.sessionController = {
    resolveAgent: async (sid) => {
      ensureSession(sid)
      return { agent: agents.get(sid) }
    },
    page: async ({ address }) => {
      const s = ensureSession(address.sessionId)
      return { records: s.events.map(event => ({ event })), hasMore: false }
    },
    create: async (opts) => {
      const sid = `eph_${nextEph++}`
      createdSessions.push({ sid, opts })
      ensureSession(sid)
      return { sessionId: sid }
    },
    prompt: async (req) => {
      prompted.push(req)
      const text = req.content.filter(c => c.type === 'text').map(c => c.text).join('')
      emitSessionEvent(req.sessionId, { type: 'turn/start', seq: ++seqCounter, time: Date.now(), data: { turn: 1 } })
      emitSessionEvent(req.sessionId, {
        type: 'user/message',
        seq: ++seqCounter,
        time: Date.now(),
        data: { content: req.content, source: { kind: 'user', rpcId: req.requestId } },
      })
      if (!text.includes('HOLD_OPEN')) {
        setTimeout(() => {
          emitSessionEvent(req.sessionId, {
            type: 'assistant/message',
            seq: ++seqCounter,
            time: Date.now(),
            data: { message: { content: [{ type: 'text', text: `reply:${req.sessionId}:${text}` }] }, usage: { inputTokens: 5, outputTokens: 3, cacheReadTokens: 0 } },
          })
          emitSessionEvent(req.sessionId, { type: 'turn/end', seq: ++seqCounter, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        }, 10)
      }
      return { accepted: true }
    },
  }

  const rt = createRuntime(ctx, { home })
  return {
    home, rt, createdSessions, archivedSessions, prompted,
    async startApi() {
      await rt.load()
      const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
      const base = view.baseUrl
      const { token } = await rt.apiEndpoint('api-token-create', {
        name: 'test',
        scopes: ['read', 'message'],
        targetScope: 'all_public',
      })
      const req = async (path, { method = 'GET', body, headers = {} } = {}) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
          body: body ? JSON.stringify(body) : undefined,
        })
        return { status: res.status, json: await res.json() }
      }
      return { req }
    },
    async cleanup() {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('external API supports both main chat and isolated ephemeral sessions', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  const { req } = await h.startApi()

  // 1. Default mode stays on main chat (sessionMode: 'main')
  const mainRes = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', text: 'hello main', wait: 5 },
    headers: { 'Idempotency-Key': 'k-main-1' },
  })
  assert.equal(mainRes.status, 200, JSON.stringify(mainRes.json))
  assert.equal(mainRes.json.sessionMode, 'main')
  assert.equal(mainRes.json.sessionId, 'b1')
  assert.equal(h.createdSessions.length, 0)

  // 2. Invalid session value fails with 400 api/invalid
  const badRes = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', session: 'bogus', text: 'bad' },
  })
  assert.equal(badRes.status, 400)
  assert.equal(badRes.json.error.code, 'api/invalid')

  // 3. Two ephemeral runs create two distinct blank sessions, never redirect to b1, and clean up
  const [e1, e2] = await Promise.all([
    req('/v1/bots/b1/messages', {
      method: 'POST',
      body: { mode: 'chat', session: 'ephemeral', text: 'case-1', wait: 5 },
      headers: { 'Idempotency-Key': 'k-eph-1' },
    }),
    req('/v1/bots/b1/messages', {
      method: 'POST',
      body: { mode: 'chat', session: 'ephemeral', text: 'case-2', wait: 5 },
      headers: { 'Idempotency-Key': 'k-eph-2' },
    }),
  ])
  assert.equal(e1.status, 200, JSON.stringify(e1.json))
  assert.equal(e2.status, 200, JSON.stringify(e2.json))
  assert.equal(e1.json.sessionMode, 'ephemeral')
  assert.equal(e2.json.sessionMode, 'ephemeral')
  assert.notEqual(e1.json.sessionId, 'b1')
  assert.notEqual(e2.json.sessionId, 'b1')
  assert.notEqual(e1.json.sessionId, e2.json.sessionId)
  assert.equal(e1.json.output.text, `reply:${e1.json.sessionId}:case-1`)
  assert.equal(e2.json.output.text, `reply:${e2.json.sessionId}:case-2`)
  assert.equal(h.rt.chatOf('b1'), 'b1')
  assert.equal(h.rt.chatOwners.has(e1.json.sessionId), false)
  assert.equal(h.rt.taskOwners.has(e1.json.sessionId), false)
  assert.ok(h.archivedSessions.some(a => a.sid === e1.json.sessionId))
  assert.ok(h.archivedSessions.some(a => a.sid === e2.json.sessionId))

  // 4. Reusing Idempotency-Key with a different session mode is rejected
  const conflict = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', session: 'main', text: 'case-1' },
    headers: { 'Idempotency-Key': 'k-eph-1' },
  })
  assert.equal(conflict.status, 409)

  // 5. Cancelling an active ephemeral run stops/archives only the ephemeral session
  const held = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', session: 'ephemeral', text: 'HOLD_OPEN' },
    headers: { 'Idempotency-Key': 'k-eph-hold' },
  })
  assert.ok([200, 202].includes(held.status), JSON.stringify(held.json))
  const heldSid = held.json.sessionId
  const cancelled = await req(`/v1/runs/${held.json.runId}/cancel`, { method: 'POST' })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json))
  assert.equal(cancelled.json.status, 'stopped')
  assert.equal(h.rt.chatOf('b1'), 'b1')
  assert.ok(h.archivedSessions.some(a => a.sid === heldSid && a.opts?.stopActivity === true))
})
