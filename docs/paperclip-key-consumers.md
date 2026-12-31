# Paperclip key consumers

_Last updated: 2026-12-20 by an agent. Last checked: 2027-01-01 by Claude (partly: source groups)._

Before revoking a key, collect a current binding-name inventory for each relevant Worker and environment in the edge-hub and gateway, each relevant PC process environment and agent config, and each Paperclip VM service environment file. Use the Paperclip board key ID where possible, especially if names are reused. Run the check with Node.js 24.

```sh
node pc/scripts/paperclip-key-consumers.mjs <board-key-id-or-name> <inventory.json>
```

The inventory has five required source groups. Each array entry covers one source. Relative paths resolve from the inventory file. Output identifies the source by group and one-based position, followed by the binding name.

```json
{
  "edge-hub": [{"type":"worker","file":"hub-secret-list.json","keys":{"PAPERCLIP_API_KEY":{"id":"example-id","name":"Example board key"}}}],
  "gateway": [{"type":"worker","file":"gateway-secret-list.json","keys":{}}],
  "pc-env": [{"type":"process-env","keys":{}}],
  "pc-agent": [{"type":"json-env","file":"agent.json","path":["mcpServers","paperclip","env"],"keys":{}}],
  "vm-env": [{"type":"names","file":"vm-paperclip-env-names.json","keys":{}}]
}
```

- `worker` reads the JSON array from the Worker secret-list command for the specific script and environment. Also check the deployed Worker bindings and record each `secretsStoreSecret` binding name in a `names` entry. The edge hub can use `SS_PAPERCLIP_API_KEY` before falling back to `PAPERCLIP_API_KEY`. `names` accepts a JSON array of binding names for any group. Use it for reviewed config inventories and when transferring names across hosts.
- `process-env` checks the environment names visible to the current process. `env` reads a local file with dotenv assignments, including quoted multiline values. Unsupported syntax blocks clearance. Check each service’s live `EnvironmentFile` paths, such as `/etc/paperclip/paperclip.env` and `/etc/paperclip/cloud-worker.env`. Use a reviewed names-only inventory if the file uses other syntax or the checker runs on another host. Keep the source files on their original hosts. `json-env` uses `path` to select the agent’s environment object. Use one entry per object.
- `keys` records each binding's board key `id` and `name` from provisioning or rotation records. A binding name such as `PAPERCLIP_API_KEY` alone cannot identify the key it holds. The check flags detected Paperclip key/token names without attribution. List aliases explicitly in `keys`. For file-pointer bindings such as `PAPERCLIP_WORKER_TOKEN_FILE`, attribute the board key provisioned at the referenced path. Update mappings after rotations or removals. Keep the inventory and captures outside source control.

Exit `1` means a confirmed holder was printed to stdout. Exit `2` means inspection was incomplete and no confirmed holder was found. Inventory problems and unverified bindings go to stderr even when there is a confirmed holder. Exit `0` means the supplied inventories showed no holder. Its coverage depends on the freshness and completeness of those inventories and mappings. Resolve any source or mapping gaps before revocation.
