// Read-only recovery when a Paperclip webhook is lost. JSON in, metadata only out.
// Supply authoritative read_task snapshots, the agent-updates read_document result
// and a trusted list of expected task and agent IDs. Never accept IDs from comments.
// Keep the last confirmed fingerprint per test in the existing consumer's state.
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {readFileSync} from 'node:fs'

const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function reconcile({companyId, boardId, document, tests, snapshots, confirmed = {}}) {
  if (![companyId, boardId].every(uuid) || document?.issueId !== boardId ||
      (document.companyId != null && document.companyId !== companyId) ||
      document.key !== 'agent-updates' || document.deletedAt ||
      !Number.isSafeInteger(document.latestRevisionNumber) || document.latestRevisionNumber < 1 ||
      !Array.isArray(tests) || !tests.length || !Array.isArray(snapshots)) throw Error('invalid scope')
  const seen = new Set()
  return tests.map(({taskId, agentId, entryId}) => {
    if (![taskId, agentId].every(uuid) || taskId === boardId || seen.has(taskId) ||
        typeof entryId !== 'string' || !/^PC-CHECK-\d{8}-\d{2}$/.test(entryId)) throw Error('invalid target')
    seen.add(taskId)
    const revision = document.latestRevisionNumber
    const entries = document.body.split(/\r?\n/).filter(line => line.startsWith('- ' + entryId + ' |'))
    if (entries.length !== 1) throw Error('ambiguous check')
    const matches = snapshots.filter(s => s?.task?.id === taskId)
    const result = (status, evidence = []) => {
      const fingerprint = digest([companyId, boardId, taskId, agentId, entryId, status, evidence])
      return {taskId, status, fingerprint, changed: confirmed[taskId] !== fingerprint}
    }
    if (matches.length !== 1) return result('snapshot_unavailable')
    const {task, comments} = matches[0]
    if (task.companyId !== companyId || task.assigneeAgentId !== agentId ||
        task.deletedAt || !Array.isArray(comments)) return result('scope_changed')
    const rows = new Map()
    for (const c of comments) {
      if (c?.authorAgentId !== agentId || c.deletedAt) continue
      if (!uuid(c.id) || c.issueId !== taskId || c.authorUserId != null ||
          (c.companyId != null && c.companyId !== companyId) || typeof c.body !== 'string')
        return result('invalid_evidence')
      if (rows.has(c.id) && rows.get(c.id) !== c.body) return result('conflicting_evidence')
      rows.set(c.id, c.body)
    }
    // Keep failures visible even if their text happens to quote both expected fields.
    const evidence = [...rows].sort(([a],[b]) => a.localeCompare(b))
    if (['blocked','cancelled'].includes(task.status)) return result(task.status, evidence)
    if (!rows.size) return result(task.status === 'done' ? 'missing_receipt' : 'pending')
    const candidate = evidence.some(([,body]) => body.split(/[^A-Za-z0-9_-]+/).includes(entryId) &&
      new RegExp('\\brevision\\s*[:=#]?\\s*' + revision + '\\b','i').test(body))
    // Text is untrusted. A reviewer must confirm the historical revision, instruction
    // loading and the source run before declaring success. Never infer a pass here.
    return result(candidate ? 'review_candidate' : 'review_unmatched', evidence)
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
