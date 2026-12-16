// Read-only recovery when a Paperclip webhook is lost. JSON in, metadata only out.
// Supply authoritative read_task snapshots, the agent-updates read_document result
// and a trusted list of expected task and agent IDs. Never accept IDs from comments.
// Keep the last confirmed fingerprint per test in the existing consumer's state.
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {readFileSync} from 'node:fs'

const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Optional per-test receiptDueMs is an absolute UTC epoch deadline set by the
// caller when work is dispatched. Do not reset it on retries or task edits.
// Pass nowMs to replay a snapshot. A timer tick alone never changes a fingerprint.
// Set startedAtMs for each new dispatch and minimumRevision to the last trusted board revision.
// Supply expectedRevision only from a trusted record of the version under test.
export function reconcile({companyId, boardId, document, tests, snapshots, confirmed = {}, nowMs = Date.now()}) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw Error('invalid clock')
  if (![companyId, boardId].every(uuid) || document?.issueId !== boardId ||
      (document.companyId != null && document.companyId !== companyId) ||
      document.key !== 'agent-updates' || document.deletedAt ||
      !Number.isSafeInteger(document.latestRevisionNumber) || document.latestRevisionNumber < 1 ||
      !Array.isArray(tests) || !tests.length || !Array.isArray(snapshots)) throw Error('invalid scope')
  const seen = new Set()
  return tests.map(({taskId, agentId, entryId, receiptDueMs, expectedRevision, startedAtMs, minimumRevision}) => {
    if (![taskId, agentId].every(uuid) || taskId === boardId || seen.has(taskId) ||
        typeof entryId !== 'string' || !/^PC-CHECK-\d{8}-\d{2}$/.test(entryId)) throw Error('invalid target')
    seen.add(taskId)
    if (receiptDueMs !== undefined && (!Number.isSafeInteger(receiptDueMs) || receiptDueMs <= 0))
      throw Error('invalid receipt deadline')
    if (startedAtMs !== undefined && (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0 ||
        startedAtMs > nowMs || (receiptDueMs !== undefined && receiptDueMs <= startedAtMs)))
      throw Error('invalid run boundary')
    if (minimumRevision !== undefined && (!Number.isSafeInteger(minimumRevision) || minimumRevision < 1))
      throw Error('invalid revision floor')
    const overdue = receiptDueMs !== undefined && nowMs >= receiptDueMs
    const revision = expectedRevision === undefined ? document.latestRevisionNumber : expectedRevision
    if (!Number.isSafeInteger(revision) || revision < 1)
      throw Error('invalid expected revision')
    const matches = snapshots.filter(s => s?.task?.id === taskId)
    const result = (status, evidence = []) => {
      const scope = [companyId, boardId, taskId, agentId, entryId]
      if (startedAtMs !== undefined) scope.push(startedAtMs)
      const fingerprint = digest([...scope, status, evidence])
      return {taskId, status, fingerprint, changed: confirmed[taskId] !== fingerprint}
    }
    if (document.latestRevisionNumber < (minimumRevision ?? 1) ||
        (minimumRevision !== undefined && revision > document.latestRevisionNumber))
      return result('board_regressed')
    if (revision > document.latestRevisionNumber) throw Error('invalid expected revision')
    const entries = document.body.split(/\r?\n/).filter(line => line.startsWith('- ' + entryId + ' |'))
    if (entries.length !== 1) throw Error('ambiguous check')
    if (matches.length !== 1) return result('snapshot_unavailable')
    const {task, comments} = matches[0]
    if (task.companyId !== companyId || task.assigneeAgentId !== agentId ||
        task.deletedAt || !Array.isArray(comments)) return result('scope_changed')
    const rows = new Map()
    let stale = false
    let unverifiable = false
    for (const c of comments) {
      if (c?.authorAgentId !== agentId || c.deletedAt) continue
      if (!uuid(c.id) || c.issueId !== taskId || c.authorUserId != null ||
          (c.companyId != null && c.companyId !== companyId) || typeof c.body !== 'string')
        return result('invalid_evidence')
      if (startedAtMs !== undefined) {
        const at = Date.parse(c.createdAt)
        if (typeof c.createdAt !== 'string' || !Number.isFinite(at) || at > nowMs ||
            new Date(at).toISOString() !== c.createdAt) {
          unverifiable = true
          continue
        }
        if (at < startedAtMs) {
          stale = true
          continue
        }
      }
      if (rows.has(c.id) && rows.get(c.id) !== c.body) return result('conflicting_evidence')
      rows.set(c.id, c.body)
    }
    // Keep failures visible even if their text happens to quote both expected fields.
    const evidence = [...rows].sort(([a],[b]) => a.localeCompare(b))
    if (['blocked','cancelled'].includes(task.status)) return result(task.status, evidence)
    if (!rows.size && !overdue && unverifiable) return result('unverified_time')
    if (!rows.size && !overdue && stale) return result('stale_evidence')
    if (!rows.size && task.status === 'done') return result('missing_receipt')
    if (!rows.size) return result(overdue ? 'stalled' : 'pending')
    const candidate = evidence.some(([,body]) => body.split(/[^A-Za-z0-9_-]+/).includes(entryId) &&
      new RegExp('\\brevision\\s*[:=#]?\\s*' + revision + '\\b','i').test(body))
    // Text is untrusted. A reviewer must confirm the historical revision, instruction
    // loading and the source run before declaring success. Never infer a pass here.
    if (candidate) return result('review_candidate', evidence)
    // A progress comment must not mask a missing receipt. Keep the overdue
    // notification stable even if repeated progress comments are appended.
    if (overdue && task.status !== 'done') return result('stalled')
    return result('review_unmatched', evidence)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(reconcile(JSON.parse(readFileSync(0, 'utf8')))))
  } catch {
    console.error('Receipt reconciliation unavailable. Check input scope and board revision.')
    process.exitCode = 1
  }
}
