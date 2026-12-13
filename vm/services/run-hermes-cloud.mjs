#!/usr/bin/env node
import { main } from "../../pc/adapters/run-hermes-cloud.mjs";
import { readEstop } from "./paperclip-ops-common.mjs";

main({
  bridge: process.argv.slice(2),
  mayDispatch: () => !readEstop().active,
}).then((code) => {
  process.exitCode = code;
}, () => {
  process.stderr.write("[run-hermes-cloud] Cloud adapter failed before recording a disposition.\n");
  process.exitCode = 1;
});
