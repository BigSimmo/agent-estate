import { defineConfig, bindings } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  accountId: "3595a7fd319d3f70688957006273406a",
  worker: {
    name: "josh-mcp-control",
    compatibilityDate: "2026-12-01",
    entrypoint,
    workersDev: false,
    domains: ["mcp-control.joshsimpson.me"],
    observability: { enabled: true },
    env: {
      EDGE_HUB_URL: bindings.text("https://edge.joshsimpson.me"),
      ACCESS_TEAM_DOMAIN: bindings.text("young-star-3948.cloudflareaccess.com"),
      READ_ONLY_MODE: bindings.text("true"),
    },
  },
});
