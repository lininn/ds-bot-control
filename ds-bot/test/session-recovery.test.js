// Host-side coverage for the session-recovery module (#3093 / #4148): offline repair
// command quoting, on-demand inspection boundaries, generation guards, and the
// local-only quarantine view carried on `state`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { createRuntime } from '../index.js'
import { install as installRecovery } from '../src/host/session-recovery.js'
import {
  OFFLINE_REPAIR_DOCS_URL,
  REMOTE_CORRUPT_SESSION_MESSAGE,
  buildOfflineRepairCommand,
  buildSessionRecoveryCommands,
  isCorruptSessionError,
} from '../src/shared/session-corruption.js'
import { fakeContext } from './fake-ctx.js'

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function writeV4ZstdLog(filePath, header, rawRows) {
  const headerLine = `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
  const encodedRows = rawRows.map(ev => JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(ev))).join('\n') + '\n'
  writeFileSync(filePath, Buffer.concat([zstdFrame(headerLine), zstdFrame(encodedRows)]))
}

function makeRepairableOutOfTurnRows() {
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'step/start', time: 3, data: { turn: 1, step: 1 } },
    {
      seq: 3,
      type: 'assistant/message',
      time: 4,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }],
        },
      },
    },
    { seq: 4, type: 'tool/call', time: 5, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 5, type: 'tool/result', time: 6, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'original tool output' }], isError: false }) } },
    { seq: 6, type: 'step/end', time: 7, data: { turn: 1, step: 1 } },
    { seq: 7, type: 'turn/end', time: 8, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 8, type: 'compaction/prune', time: 9, data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 10 } },
    { seq: 9, type: 'tool/result', time: 10, sourceEventSeqs: [5], surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: '[pruned]' }], isError: false }) } },
  ]
}

test('offline repair command builder safely quotes POSIX and PowerShell paths and rejects control chars', () => {
  const posixPath = "/tmp/my $HOME `id` 'session'/session.v4.jsonl.zstd"
  const posix = buildSessionRecoveryCommands(posixPath, { platform: 'darwin' })
  assert.equal(posix.shell, 'posix')
  assert.equal(posix.hasPath, true)
  assert.ok(posix.repairCommand.includes('-- ds-bot repair-session --in-place '))
  assert.ok(posix.repairCommand.endsWith("'/tmp/my $HOME `id` '\\''session'\\''/session.v4.jsonl.zstd'"))
  assert.ok(posix.checkCommand.includes('-- ds-bot repair-session --check '))

  const winPath = "C:\\Users\\O'Neil\\O\u2019Brien\u2018test\u201a\u201b\\%TEMP%\\$env\\session.v4.jsonl.zstd"
  const win = buildSessionRecoveryCommands(winPath, { platform: 'win32' })
  assert.equal(win.shell, 'powershell')
  assert.equal(win.hasPath, true)
  assert.ok(win.repairCommand.endsWith("'C:\\Users\\O''Neil\\O\u2019\u2019Brien\u2018\u2018test\u201a\u201a\u201b\u201b\\%TEMP%\\$env\\session.v4.jsonl.zstd'"))

  assert.equal(buildOfflineRepairCommand({ args: ['--check'], paths: ['/tmp/bad\npath'], platform: 'linux' }), null)
  const unsafe = buildSessionRecoveryCommands('/tmp/bad\u202epath', { platform: 'linux' })
  assert.equal(unsafe.hasPath, false)
  assert.equal(unsafe.docsUrl, OFFLINE_REPAIR_DOCS_URL)
  assert.equal(isCorruptSessionError({ code: 'bot/session-corrupt' }), true)
  assert.equal(isCorruptSessionError(new Error('session not found')), false)
})

test('host session-recovery endpoint ignores client paths, marks structurally clean logs unverified, and enforces generation & remote boundaries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-recovery-host-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 's-main', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  // Log A: real repairable out-of-turn replacement (exact #3093 / #2832 shape)
  const repairablePath = join(home, 's-main.v4.jsonl.zstd')
  const headerA = { version: 4, id: 's-main', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(repairablePath, headerA, makeRepairableOutOfTurnRows())

  // Log B: structurally clean v4 log (simulating both a genuinely healthy session AND a
  // DSH-only format rejection where DSH fails with SessionFormatError while structural
  // inspection sees 0 violations -> must stay healthy for healthy sessions, `unverified` when DSH rejects).
  const unverifiedPath = join(home, 's-unverified.v4.jsonl.zstd')
  const headerB = { version: 4, id: 's-unverified', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(unverifiedPath, headerB, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hello') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const healthyPath = join(home, 's-healthy.v4.jsonl.zstd')
  const headerC = { version: 4, id: 's-healthy', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(healthyPath, headerC, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('ok') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  let releaseSlowStat
  const slowStatGate = new Promise((resolve) => { releaseSlowStat = resolve })
  let slowStatEntered
  const slowStatStarted = new Promise((resolve) => { slowStatEntered = resolve })

  const localFeedEvents = []
  ctx = fakeContext()
  ctx.sessionPersistence = {
    stat: async (id) => {
      if (id === 's-main') return { header: headerA, location: { kind: 'jsonl', path: repairablePath } }
      if (id === 's-unverified') return { header: headerB, location: { kind: 'jsonl', path: unverifiedPath } }
      if (id === 's-healthy') return { header: headerC, location: { kind: 'jsonl', path: healthyPath } }
      if (id === 's-race') {
        slowStatEntered()
        await slowStatGate
        return { header: headerA, location: { kind: 'jsonl', path: repairablePath } }
      }
      return undefined
    },
  }
  ctx.sessionController = {
    events: async ({ address }) => {
      const id = address?.sessionId
      if (id === 's-main' || id === 's-race') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
          { name: 'SessionFormatError' },
        )
      }
      if (id === 's-unverified') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: unrecognized turn/end reason (raw log: ${unverifiedPath})`),
          { name: 'SessionFormatError' },
        )
      }
      if (id === 's-healthy') {
        return { cursor: 2, records: [], hasMore: false }
      }
      throw Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' })
    },
    prompt: async ({ sessionId }) => {
      if (sessionId === 's-main') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
          { name: 'SessionFormatError' },
        )
      }
    },
    resolveAgent: async (id) => {
      if (id === 's-main') {
        return {
          error: Object.assign(
            new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
            { name: 'SessionFormatError' },
          ),
        }
      }
      return { agent: { id, session: { id } } }
    },
  }

  const rt = createRuntime(ctx, { home })
  const origPublishLocal = rt.publishLocalFeed
  rt.publishLocalFeed = (event, data) => {
    localFeedEvents.push({ event, data })
    return origPublishLocal?.(event, data)
  }

  // 1) Local `session-recovery` inspects via DSH stat and ignores client-injected path/error text.
  const localRes = await rt.channelCall('session-recovery', {
    sessionId: 's-main',
    logPath: '/etc/passwd',
    error: '(raw log: /etc/passwd)',
  })
  assert.equal(localRes.ok, true)
  assert.equal(localRes.value.record.status, 'repairable')
  assert.equal(localRes.value.record.repairable, true)
  assert.equal(localRes.value.record.logPath, repairablePath)
  assert.match(localRes.value.record.repairCommand, /npm exec --legacy-peer-deps .*-- ds-bot repair-session --in-place /)
  assert.ok(localFeedEvents.some(e => e.event === 'live'))

  // 2) Healthy and unknown sessions probed via `session-recovery` are NEVER quarantined,
  //    and client-crafted `(raw log: ...)` error text is ignored.
  const healthyRes = await rt.channelCall('session-recovery', { sessionId: 's-healthy' })
  assert.equal(healthyRes.ok, true)
  assert.equal(healthyRes.value.record, null)
  assert.equal(rt.corruptSessionOf('s-healthy'), undefined, 'healthy session must never be quarantined')

  const spoofRes = await rt.channelCall('session-recovery', {
    sessionId: 's-unknown',
    error: `stored log is corrupt (raw log: ${repairablePath})`,
  })
  assert.equal(spoofRes.ok, true)
  assert.equal(spoofRes.value.record, null)
  assert.equal(rt.corruptSessionOf('s-unknown'), undefined, 'unknown session must never be quarantined')

  // 3) Structurally clean log that DSH rejected stays quarantined as `unverified` (never cleared).
  const unverifiedRes = await rt.channelCall('session-recovery', { sessionId: 's-unverified' })
  assert.equal(unverifiedRes.ok, true)
  assert.equal(unverifiedRes.value.record.status, 'unverified')
  assert.equal(unverifiedRes.value.record.repairable, false)
  assert.ok(rt.corruptSessionOf('s-unverified'), 'unverified session must stay quarantined')

  // 4) Generation guard: a slow in-flight check cannot re-quarantine after clearCorruptSession.
  const slowCheck = rt.inspectCorruptSession('s-race')
  await slowStatStarted
  rt.clearCorruptSession('s-race')
  releaseSlowStat()
  const staleResult = await slowCheck
  assert.equal(staleResult, undefined)
  assert.equal(rt.corruptSessionOf('s-race'), undefined, 'stale check must not write back after clear')

  // 5) Remote boundary: `session-recovery` refused, `state` strips `corruptSessions`, and
  //    remote `send` never leaks local filesystem paths or shell commands.
  const remoteRecovery = await rt.channelCall('session-recovery', { sessionId: 's-main' }, undefined, { remote: true })
  assert.equal(remoteRecovery.ok, false)
  assert.equal(remoteRecovery.error.code, 'bot/refused')

  const localState = await rt.channelCall('state', {})
  assert.equal(localState.ok, true)
  assert.equal(localState.value.corruptSessions['s-main']?.status, 'repairable')

  const remoteState = await rt.channelCall('state', {}, undefined, { remote: true })
  assert.equal(remoteState.ok, true)
  assert.equal(remoteState.value.corruptSessions, undefined, 'remoteLive must strip corruptSessions')

  const remoteSend = await rt.channelCall('send', { sessionId: 's-main', text: 'ping' }, undefined, { remote: true })
  assert.equal(remoteSend.ok, false)
  assert.equal(remoteSend.error.code, 'bot/session-corrupt')
  assert.equal(remoteSend.error.message, REMOTE_CORRUPT_SESSION_MESSAGE)
  assert.equal(remoteSend.error.message.includes(home), false, 'remote send error must never leak local paths')
})

test('recovery install tolerates a context without sessionController services', async () => {
  const warnings = []
  const rt = { ctx: { effect: () => () => {}, get: () => undefined }, warn: (...args) => warnings.push(args.join(' ')) }
  installRecovery(rt)
  assert.equal(await rt.inspectCorruptSession('../etc/passwd'), undefined)
  assert.equal(await rt.inspectCorruptSession('s-unknown'), undefined)
  assert.deepEqual(rt.corruptSessionsView(), {})
  assert.equal(rt.isCorruptSessionError(new Error('stored log is corrupt')), true)
})
