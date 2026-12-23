import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

function createHarness({ home: existingHome, sessions = new Map(), archivedSessions = [], createdSessions = [], prompted = [], missingSessions = new Set() } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'dsb-extapi-ephemeral-'))
  const workDir = join(home, 'work')
  if (!existingHome) {
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['b1', 'b2'],
      bots: {
        b1: { id: 'b1', name: 'Chief', role: 'Investigator', instructions: 'readonly', createdAt: 1 },
        b2: { id: 'b2', name: 'Other', role: 'Helper', instructions: 'readonly', createdAt: 2 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      revision: 1,
    }))
  }

  const attachments = fakeAttachments(home)
  const agents = new Map()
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
      if (missingSessions.has(address.sessionId)) {
        const err = new Error(`Session ${address.sessionId} not found`)
        err.name = 'SessionPersistenceNotFoundError'
        throw err
      }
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
          if (text.includes('WITH_TOOL')) {
            emitSessionEvent(req.sessionId, {
              type: 'tool/call',
              seq: ++seqCounter,
              time: Date.now(),
              data: { callId: 'call_1', name: 'search_files', arguments: { path: '/Users/alice/secret' } },
            })
            emitSessionEvent(req.sessionId, {
              type: 'assistant/message',
              seq: ++seqCounter,
              time: Date.now(),
              data: { message: { content: [{ type: 'text', text: 'intermediate note' }] }, usage: { inputTokens: 2, outputTokens: 2, cacheReadTokens: 0 } },
            })
          }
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
    home, rt, sessions, createdSessions, archivedSessions, prompted, missingSessions,
    async startApi() {
      await rt.load()
      const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
      const base = view.baseUrl
      const { token } = await rt.apiEndpoint('api-token-create', {
        name: 'test',
        scopes: ['read', 'message'],
        targetScope: 'all_public',
      })
      const makeReq = bearer => async (path, { method = 'GET', body, headers = {} } = {}) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { Authorization: `Bearer ${bearer}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
          body: body ? JSON.stringify(body) : undefined,
        })
        return { status: res.status, json: await res.json() }
      }
      const createToken = async (opts) => {
        const created = await rt.apiEndpoint('api-token-create', opts)
        return makeReq(created.token)
      }
      return { req: makeReq(token), createToken, base, token }
    },
    async stop() {
      await ctx.dispose()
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

test('GET /v1/runs/:runId/transcript reads ephemeral, main, cancelled, paginated, sanitized, and post-restart runs', async (t) => {
  const h = createHarness()
  const { req, createToken } = await h.startApi()

  // 1. Main run transcript works
  const mainRun = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', text: 'hello main', wait: 5 },
    headers: { 'Idempotency-Key': 't-main-1' },
  })
  assert.equal(mainRun.status, 200, JSON.stringify(mainRun.json))
  const mainTx = await req(`/v1/runs/${mainRun.json.runId}/transcript`)
  assert.equal(mainTx.status, 200, JSON.stringify(mainTx.json))
  assert.equal(mainTx.json.runId, mainRun.json.runId)
  assert.equal(mainTx.json.sessionMode, 'main')
  assert.equal(mainTx.json.sessionId, 'b1')
  assert.equal(mainTx.json.hasMore, false)
  assert.equal(mainTx.json.nextBeforeSeq, null)
  assert.deepEqual(mainTx.json.items.map(i => [i.who, i.text]), [
    ['user', 'hello main'],
    ['assistant', 'reply:b1:hello main'],
  ])

  // 2. Completed ephemeral run transcript contains prompt, tool (opt-in), and replies,
  //    redacts absolute paths/secrets, and stays invisible in GET /v1/bots/b1/messages
  const ephPrompt = `WITH_TOOL inspect ${join(h.home, 'secret.txt')} and /Users/alice/private.md with sk-1234567890abcdef`
  const ephRun = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', session: 'ephemeral', text: ephPrompt, wait: 5 },
    headers: { 'Idempotency-Key': 't-eph-1' },
  })
  assert.equal(ephRun.status, 200, JSON.stringify(ephRun.json))
  const ephSid = ephRun.json.sessionId

  const ephTx = await req(`/v1/runs/${ephRun.json.runId}/transcript`)
  assert.equal(ephTx.status, 200, JSON.stringify(ephTx.json))
  assert.equal(ephTx.json.sessionMode, 'ephemeral')
  assert.equal(ephTx.json.sessionId, ephSid)
  assert.equal(ephTx.json.items.length, 3)
  assert.deepEqual(ephTx.json.items.map(i => i.who), ['user', 'assistant', 'assistant'])
  assert.ok(!ephTx.json.items[0].text.includes(h.home), ephTx.json.items[0].text)
  assert.ok(!ephTx.json.items[0].text.includes('/Users/alice/private.md'), ephTx.json.items[0].text)
  assert.ok(!ephTx.json.items[0].text.includes('sk-1234567890abcdef'), ephTx.json.items[0].text)
  assert.ok(ephTx.json.items[0].text.includes('[path]'), ephTx.json.items[0].text)
  assert.ok(ephTx.json.items[0].text.includes('sk-[hidden]'), ephTx.json.items[0].text)
  assert.equal(ephTx.json.items[1].text, 'intermediate note')
  assert.ok(ephTx.json.items[2].text.startsWith(`reply:${ephSid}:WITH_TOOL inspect`))
  assert.ok(ephTx.json.items.every(i => Number.isInteger(i.seq) && Number.isFinite(i.time)))

  // includeTools=true includes compact tool call entry
  const ephTxTools = await req(`/v1/runs/${ephRun.json.runId}/transcript?includeTools=true`)
  assert.equal(ephTxTools.status, 200, JSON.stringify(ephTxTools.json))
  assert.deepEqual(ephTxTools.json.items.map(i => i.who), ['user', 'tool', 'assistant', 'assistant'])
  assert.equal(ephTxTools.json.items[1].tool, 'search_files')
  assert.equal(ephTxTools.json.items[1].callId, 'call_1')
  assert.equal(ephTxTools.json.items[1].text, 'search_files')

  // Must NOT appear in GET /v1/bots/b1/messages
  const botHistory = await req('/v1/bots/b1/messages')
  assert.equal(botHistory.status, 200, JSON.stringify(botHistory.json))
  const historyBlob = JSON.stringify(botHistory.json)
  assert.ok(!historyBlob.includes(ephSid))
  assert.ok(!historyBlob.includes('intermediate note'))
  assert.ok(!historyBlob.includes('WITH_TOOL'))

  // 3. Pagination with limit + beforeSeq walks backwards cleanly without gaps/duplicates
  const p1 = await req(`/v1/runs/${ephRun.json.runId}/transcript?limit=2`)
  assert.equal(p1.status, 200)
  assert.equal(p1.json.hasMore, true)
  assert.equal(p1.json.items.length, 2)
  assert.equal(p1.json.nextBeforeSeq, p1.json.items[0].seq)
  assert.deepEqual(p1.json.items.map(i => i.seq), ephTx.json.items.slice(1).map(i => i.seq))

  const p2 = await req(`/v1/runs/${ephRun.json.runId}/transcript?limit=2&beforeSeq=${p1.json.nextBeforeSeq}`)
  assert.equal(p2.status, 200)
  assert.equal(p2.json.hasMore, false)
  assert.equal(p2.json.nextBeforeSeq, null)
  assert.deepEqual(p2.json.items.map(i => i.seq), [ephTx.json.items[0].seq])

  // Invalid beforeSeq rejected with 400
  const badSeq = await req(`/v1/runs/${ephRun.json.runId}/transcript?beforeSeq=abc`)
  assert.equal(badSeq.status, 400)
  assert.equal(badSeq.json.error.code, 'api/invalid')

  // 4. Cancelled ephemeral run transcript remains readable and hidden from main chat
  const held = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', session: 'ephemeral', text: 'HOLD_OPEN cancel me' },
    headers: { 'Idempotency-Key': 't-eph-hold' },
  })
  assert.ok([200, 202].includes(held.status), JSON.stringify(held.json))
  const cancelled = await req(`/v1/runs/${held.json.runId}/cancel`, { method: 'POST' })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.json.status, 'stopped')
  const heldTx = await req(`/v1/runs/${held.json.runId}/transcript`)
  assert.equal(heldTx.status, 200)
  assert.equal(heldTx.json.sessionMode, 'ephemeral')
  assert.deepEqual(heldTx.json.items.map(i => [i.who, i.text]), [['user', 'HOLD_OPEN cancel me']])
  const botHistoryAfterCancel = await req('/v1/bots/b1/messages')
  assert.ok(!JSON.stringify(botHistoryAfterCancel.json).includes('HOLD_OPEN cancel me'))

  // 5. Unknown runId returns 404
  const missing = await req('/v1/runs/run_doesnotexist/transcript')
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error.code, 'run/not-found')

  // 6. Unauthorized scope and unauthorized target access are rejected
  const noReadReq = await createToken({ name: 'msg-only', scopes: ['message'], targetScope: 'all_public' })
  const noReadRes = await noReadReq(`/v1/runs/${ephRun.json.runId}/transcript`)
  assert.equal(noReadRes.status, 403)
  assert.equal(noReadRes.json.error.code, 'api/scope-required')

  const otherBotReq = await createToken({ name: 'b2-only', scopes: ['read'], targetScope: 'selected', allowedBots: ['b2'] })
  const deniedTargetRes = await otherBotReq(`/v1/runs/${ephRun.json.runId}/transcript`)
  assert.equal(deniedTargetRes.status, 403)

  // 7. Missing session log on disk returns clean empty result (not 500)
  h.missingSessions.add(held.json.sessionId)
  const goneTx = await req(`/v1/runs/${held.json.runId}/transcript`)
  assert.equal(goneTx.status, 200, JSON.stringify(goneTx.json))
  assert.deepEqual(goneTx.json.items, [])
  assert.equal(goneTx.json.hasMore, false)
  assert.equal(goneTx.json.nextBeforeSeq, null)

  // 8. After simulated host restart, coordDb + archived session log still serve the transcript
  const { home, sessions, archivedSessions, createdSessions, prompted, missingSessions } = h
  await h.stop()
  const h2 = createHarness({ home, sessions, archivedSessions, createdSessions, prompted, missingSessions })
  t.after(h2.cleanup)
  const { req: req2 } = await h2.startApi()
  const afterRestart = await req2(`/v1/runs/${ephRun.json.runId}/transcript`)
  assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.json))
  assert.equal(afterRestart.json.sessionMode, 'ephemeral')
  assert.equal(afterRestart.json.sessionId, ephSid)
  assert.equal(afterRestart.json.items.length, 3)
  assert.equal(afterRestart.json.items[1].text, 'intermediate note')
})

test('GET/HEAD /v1/capabilities and safe session deletion seam', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  const { req, createToken, base, token } = await h.startApi()

  // Capabilities align with routes: runs.transcript is present, stale runs.task is gone,
  // session deletion is probed through its own step, and negotiation fields are additive.
  const caps = await req('/v1/capabilities')
  assert.equal(caps.status, 200, JSON.stringify(caps.json))
  assert.ok(caps.json.capabilities.includes('runs.transcript'))
  assert.ok(!caps.json.capabilities.includes('runs.task'))
  assert.ok(caps.json.capabilities.includes('sessions.deletion'))
  assert.equal(caps.json.sessionDeletion.supported, true)
  assert.equal(caps.json.sessionDeletion.version, 1)
  assert.equal(caps.json.relayProtocol, 2)
  assert.equal(caps.json.mobileApiVersion, 1)

  // HEAD returns metadata headers without a body; unsupported methods are 405.
  const headCaps = await fetch(`${base}/v1/capabilities`, { method: 'HEAD', headers: { Authorization: `Bearer ${token}` } })
  assert.equal(headCaps.status, 200)
  assert.equal(headCaps.headers.get('cache-control'), 'no-store')
  assert.equal(await headCaps.text(), '')
  const headHealth = await fetch(`${base}/v1/health`, { method: 'HEAD', headers: { Authorization: `Bearer ${token}` } })
  assert.equal(headHealth.status, 200)
  assert.equal(await headHealth.text(), '')
  const postCaps = await req('/v1/capabilities', { method: 'POST', body: {} })
  assert.equal(postCaps.status, 405)
  assert.equal(postCaps.json.error.code, 'api/method-not-allowed')

  // Probe is GET/HEAD only; a capability probe never authorizes the action.
  const probe = await req('/v1/sessions/deletion')
  assert.equal(probe.status, 200)
  assert.deepEqual(probe.json, { supported: true, version: 1 })
  const probePost = await req('/v1/sessions/deletion', { method: 'POST', body: {} })
  assert.equal(probePost.status, 405)

  // Completed ephemeral Run settles its session; deletion then retires it cleanly.
  const eph = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', session: 'ephemeral', text: 'delete me', wait: 5 },
    headers: { 'Idempotency-Key': 'del-1' },
  })
  assert.equal(eph.status, 200, JSON.stringify(eph.json))
  const ephSid = eph.json.sessionId
  const archivedBefore = h.archivedSessions.length

  const getDelete = await req('/v1/sessions/delete')
  assert.equal(getDelete.status, 405)
  assert.equal(getDelete.json.error.message, 'Use POST.')
  const wrongType = await req('/v1/sessions/delete', {
    method: 'POST',
    body: { sessionId: ephSid },
    headers: { 'Content-Type': 'text/plain' },
  })
  assert.equal(wrongType.status, 415)
  assert.equal(wrongType.json.error.message, 'Content-Type must be application/json.')
  const badJson = await req('/v1/sessions/delete', {
    method: 'POST',
    body: null,
    headers: { 'Content-Type': 'application/json' },
  })
  assert.equal(badJson.status, 400)
  const extraKeys = await req('/v1/sessions/delete', {
    method: 'POST',
    body: { sessionId: ephSid, extra: true },
  })
  assert.equal(extraKeys.status, 400)
  const controlChar = await req('/v1/sessions/delete', {
    method: 'POST',
    body: { sessionId: 'bad\nid' },
  })
  assert.equal(controlChar.status, 400)

  // Unknown session and a main-chat session are refused with fixed messages.
  const unknown = await req('/v1/sessions/delete', {
    method: 'POST',
    body: { sessionId: 'eph_nope' },
  })
  assert.equal(unknown.status, 404)
  assert.equal(unknown.json.error.code, 'session/not-found')
  assert.equal(unknown.json.error.message, 'Session was not found.')
  const mainSession = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', text: 'main chat', wait: 5 },
    headers: { 'Idempotency-Key': 'del-main' },
  })
  assert.equal(mainSession.status, 200)
  const mainDelete = await req('/v1/sessions/delete', {
    method: 'POST',
    body: { sessionId: mainSession.json.sessionId },
  })
  assert.equal(mainDelete.status, 409)
  assert.equal(mainDelete.json.error.code, 'session/not-ephemeral')

  // An active ephemeral Run refuses deletion while it is still open.
  const held = await req('/v1/bots/b1/messages', {
    method: 'POST',
    body: { mode: 'chat', session: 'ephemeral', text: 'HOLD_OPEN keep' },
    headers: { 'Idempotency-Key': 'del-held' },
  })
  assert.ok([200, 202].includes(held.status), JSON.stringify(held.json))
  const activeDelete = await req('/v1/sessions/delete', {
    method: 'POST',
    body: { sessionId: held.json.sessionId },
  })
  assert.equal(activeDelete.status, 409, JSON.stringify(activeDelete.json))
  assert.equal(activeDelete.json.error.code, 'session/active')
  assert.equal(activeDelete.json.error.message, 'Session has active work.')

  // Stopping that run settles it, after which deletion succeeds and retires the session.
  const stopped = await req(`/v1/runs/${held.json.runId}/cancel`, { method: 'POST' })
  assert.equal(stopped.status, 200)
  const deleted = await req('/v1/sessions/delete', {
    method: 'POST',
    body: { sessionId: held.json.sessionId },
  })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json))
  assert.deepEqual(deleted.json, { deleted: true, sessionId: held.json.sessionId })
  assert.ok(h.archivedSessions.length >= archivedBefore + 1)
  assert.ok(h.archivedSessions.some(a => a.sid === held.json.sessionId && a.opts?.stopActivity === true))
  assert.equal(h.rt.chatOwners.has(held.json.sessionId), false)
  assert.equal(h.rt.taskOwners.has(held.json.sessionId), false)

  // A token scoped only to read still cannot delete; another token's ephemeral session is hidden.
  const readOnly = await createToken({ name: 'read-only', scopes: ['read'], targetScope: 'all_public' })
  const noScope = await readOnly('/v1/sessions/delete', { method: 'POST', body: { sessionId: ephSid } })
  assert.equal(noScope.status, 403)
  assert.equal(noScope.json.error.code, 'api/scope-required')
  const other = await createToken({ name: 'other', scopes: ['message'], targetScope: 'all_public' })
  const crossToken = await other('/v1/sessions/delete', { method: 'POST', body: { sessionId: ephSid } })
  assert.equal(crossToken.status, 404)
})
