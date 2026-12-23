import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { PC_AGENT_SLUGS, AGENT_ADAPTER_FILES, resolveAgentAdapterScript } from "./paperclip-pc-worker.mjs";
import { DEFAULT_PC_AGENTS, REMOTE_RUN_PC_AGENTS } from "../../vm/services/paperclip-lease-sidecar.mjs";

// Records the live-only change of 24 Dec 2026 01:02 Perth so the next install keeps it.
test("summarizer is a remote-run PC seat that uses the Codex adapter", () => {
  assert.ok(PC_AGENT_SLUGS.has("summarizer"));
  assert.equal(AGENT_ADAPTER_FILES.summarizer, "run-codex.mjs");
  assert.equal(resolveAgentAdapterScript("Summarizer", "/adapters"), path.join("/adapters", "run-codex.mjs"));
  assert.ok(REMOTE_RUN_PC_AGENTS.has("summarizer"));
});

test("summarizer is not a default PC seat (only labelled todos or remote runs reach it)", () => {
  assert.ok(!DEFAULT_PC_AGENTS.has("summarizer"));
});
