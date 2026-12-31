// Build an offline review candidate only. Never edit a running server.
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, copyFileSync, writeFileSync, constants } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function render(source) {
  const hash = createHash("sha256").update(source).digest("hex");
  if (hash !== "b5e20a655b267a7f67491508dd98cb1e8a148a72d699a1d69b7caa9c683466a1")
    throw new Error("Unreviewed Paperclip instance-settings.js version");
  const before = source.indexOf('    router.post("/instance/task-drain",');
  const turn = source.indexOf("        const drain = await withTaskDrainTransition", before);
  const inside = source.indexOf("            const prior =", turn);
  const end = source.indexOf("        });\n        res.json(drain);", inside);
  if (!(before > 0 && turn > before && inside > turn && end > inside)) throw new Error("Route mismatch");
  const transaction = source.slice(inside, end)
    .replaceAll('req.body.purpose === "idle"', 'idle')
    .replace('startedAt: computed.startedAt,', '...(approval ? { approval } : {}), startedAt: computed.startedAt,');
  return `import { urlencoded } from "express";
import { registerMaintenance } from "./maintenance-grant.mjs";
${source.slice(0, before)}
    // Called only within the native serialized transition. Preserve native audit-before-apply.
    async function startApprovedDrain(actor, companyIds, ttlMs, idle, approval) {
${transaction}
    }
    const invalidateMaintenance = registerMaintenance(router, {
        admin: assertCanManageInstanceSettings, transition: withTaskDrainTransition,
        status: () => heartbeat.getTaskDrainStatus(), forbidden, conflict,
        parseForm: urlencoded({ extended: false, limit: "1kb", parameterLimit: 2 }),
        start: async (req, ttl, approval) => {
            const ids = await svc.listCompanyIds();
            if (!ids.includes(req.actor.companyId) || Date.now() >= approval.until)
                throw forbidden("Expired or invalid maintenance approval");
            return startApprovedDrain(getActorInfo(req), ids, ttl, false, approval);
        },
    });
${source.slice(before, inside)}            invalidateMaintenance();
            return startApprovedDrain(actor, companyIds, ttlMs, req.body.purpose === "idle");
${source.slice(end).replace("const wasActive = await withTaskDrainTransition(async () => {",
  "const wasActive = await withTaskDrainTransition(async () => {\n            invalidateMaintenance();")}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, output] = process.argv;
  const candidate = render(readFileSync(file, "utf8"));
  mkdirSync(output, { mode: 0o700 });
  copyFileSync(new URL("./maintenance-grant.mjs", import.meta.url),
    join(output, "maintenance-grant.mjs"), constants.COPYFILE_EXCL);
  writeFileSync(join(output, "instance-settings.js"), candidate, { flag: "wx" });
}
