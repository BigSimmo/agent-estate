// Stage only. Never modify an installed Paperclip package or its database.
import { readFileSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2) throw Error('Unsupported Paperclip build. Review the approval source.');
  return source.replace(anchor, () => replacement);
}

export function stage(dist, destination) {
  const route = 'routes/approvals.js';
  const records = 'lib/approval-records.js';
  const read = file => readFileSync(join(dist, file), 'utf8').replaceAll('\r\n', '\n');
  const routeStart = 'router.post("/approvals/:id/approve", validate(resolveApprovalSchema), async (req, res) => {\n        assertBoard(req);';
  const routes = replaceOnce(read(route), routeStart,
    routeStart.replace('"/approvals/:id/approve"', '["/approvals/:id/approve", "/approvals/:id/chat-approve"]') + `
        if (req.path.endsWith("/chat-approve") && !req.body.decisionNote?.startsWith("Chat decision "))
            return res.status(422).json({error:"Missing chat receipt"});`);
  const start = 'const updated = await writeApprovalChange(database, existing.companyId, async (tx) => {';
  const original = read(records);
  if (!original.includes('return tx.update(approvals)') || !original.includes('inArray(approvals.status, resolvableStatuses)'))
    throw Error('Unsupported approval transaction');
  const lib = `import { issueApprovals, issues } from "@paperclipai/db";
import { question as chatQuestion } from "./paperclip-chat-accept.mjs";
` + replaceOnce(original, start, start + `
            if (decisionNote?.startsWith("Chat decision ")) {
                const receipt = JSON.parse(decisionNote.slice("Chat decision ".length));
                // Lock the parent first. FK inserts must wait, and link deletes and
                // issue edits cannot race the joined rows once locked.
                const [locked] = await tx.select().from(approvals).where(eq(approvals.id, id)).for("update");
                const links = await tx.select({ id: issues.id, companyId: issues.companyId,
                    identifier: issues.identifier, status: issues.status, updatedAt: issues.updatedAt })
                    .from(issueApprovals).innerJoin(issues, eq(issueApprovals.issueId, issues.id))
                    .where(eq(issueApprovals.approvalId, id)).for("share");
                if (targetStatus !== "approved" || receipt.approvalId !== id ||
                    !Number.isSafeInteger(receipt.expires) || receipt.expires <= Date.now() ||
                    !locked || !receipt.revision || chatQuestion(locked, links)?.revision !== receipt.revision)
                    throw unprocessable("Chat approval expired or changed");
            }`);
  // Unique new staging root, so even an operator typo cannot overwrite live files.
  mkdirSync(destination);
  for (const name of ['routes', 'lib']) mkdirSync(join(destination, name));
  writeFileSync(join(destination, records), lib, { flag: 'wx' });
  writeFileSync(join(destination, route), routes, { flag: 'wx' });
  copyFileSync(new URL('./paperclip-chat-accept.mjs', import.meta.url), join(destination, 'lib/paperclip-chat-accept.mjs'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4) throw Error('Usage: node stage-chat-approval.mjs SERVER_DIST NEW_STAGING_DIRECTORY');
  stage(resolve(process.argv[2]), resolve(process.argv[3]));
}
