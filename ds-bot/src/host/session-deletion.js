// Safe Session deletion seam for isolated external API Sessions.
// Stock DSH owns Session files and exposes no delete primitive, so this seam never
// touches the filesystem: it only retires an ephemeral Session through the host's
// fenced lifecycle (stop live activity, release ownership, archive) — the same
// retirement `closeEphemeralSession` performs when an isolated API Run settles.
// Borrowed from dsh-go's bridge contract shape (capability probe + strict POST);
// the fork keeps its own status/message table and never claims physical deletion.
import { SESSION_ID_RE } from './session-recovery.js'

export const SESSION_DELETION_VERSION = 1

const failure = (status, code, message) => Object.assign(new Error(message), { status, code })

export function install(rt) {
  const { ctx } = rt
  const supported = () => typeof rt.closeEphemeralSession === 'function'
    && typeof rt.releaseSession === 'function'
    && typeof rt.awaitSessionRelease === 'function'
    && typeof ctx.workspaceRegistry?.archiveSession === 'function'

  async function hasActiveWork(sessionId) {
    if (rt.isSwitchingPart?.(sessionId) === true
      || rt.isCheckingContext?.(sessionId) === true
      || rt.isHandingOff?.(sessionId) === true
      || rt.isSessionDisposing?.(sessionId) === true) return true
    if (typeof ctx.waterfall === 'function') {
      try {
        const entries = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
        // Dormant enabled schedules resume transparently when due and are not live work.
        if (Array.isArray(entries) && entries.some(entry => entry?.kind !== 'schedule')) return true
      } catch {
        return true
      }
    }
    if (typeof rt.readSessionInbox === 'function') {
      try {
        const inbox = await rt.readSessionInbox(sessionId, { allowHydration: false })
        if ((inbox?.nextStep?.length ?? 0) > 0 || (inbox?.nextTurn?.length ?? 0) > 0) return true
      } catch {
        return true
      }
    }
    return false
  }

  async function hasRelatedSchedules(sessionId) {
    if (typeof rt.blockedScheduleSessionIds !== 'function') return false
    try {
      const blocked = await rt.blockedScheduleSessionIds()
      return blocked instanceof Set && blocked.has(sessionId)
    } catch {
      return true
    }
  }

  function sessionDeletionStatus() {
    return { supported: supported(), version: SESSION_DELETION_VERSION }
  }

  async function deleteEphemeralSession(sessionId) {
    if (!supported()) throw failure(503, 'session/unavailable', 'Safe session deletion is not installed on this host.')
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw failure(400, 'api/invalid', 'A valid Session id is needed.')
    }
    const owner = rt.taskOwners?.get?.(sessionId)
    if (owner !== undefined && owner.ephemeral !== true) {
      throw failure(409, 'session/not-ephemeral', 'Only ephemeral API sessions can be deleted.')
    }
    if (await hasActiveWork(sessionId)) throw failure(409, 'session/active', 'Session has active work.')
    if (await hasRelatedSchedules(sessionId)) throw failure(409, 'session/related', 'Session has related scheduled tasks.')
    try {
      await rt.closeEphemeralSession(sessionId)
      rt.releaseSession(sessionId, { reason: 'deleted', force: true })
      await rt.awaitSessionRelease(sessionId)
    } catch (error) {
      rt.warn?.('ds-bot: deleting ephemeral session %s failed: %s', sessionId, error?.message ?? error)
      throw failure(500, 'session/delete-failed', 'Session deletion failed. Retry to finish cleanup.')
    }
    return { deleted: true, sessionId }
  }

  Object.assign(rt, { sessionDeletionStatus, deleteEphemeralSession })
}
