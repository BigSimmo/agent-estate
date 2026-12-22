# Exact catalogue document updates

JOSA-1617 adds an opt-in document update that requires the existing document identity and base revision. A late lock, changed revision, moved key, or concurrent deletion fails with conflict. Existing clients retain their current behaviour.

The full reviewed upstream source delta is provider-source.patch. It applies to 89c6e38ad182962d6deb99f58580b822131316f2 and produces the reviewed change at f5eba602cb06c7125c18804e86321721658a1d6f. Four real PostgreSQL cases passed, including a blocked revision insert followed by a concurrent deletion and a conflict without recreation. The VM JavaScript patch is the ES2023 emission delta for the five runtime modules. The existing VM route hotfix was preserved by applying that delta to copies of the installed package.

The Windows MCP facility is on 2026.1117.0 and exposes the same optional contract through its existing tool. Its version-specific patch changes only the document-upsert validator and help text. With the installed runtime dependencies, a stub transport verified legacy input, strict exact UUID and base-revision validation, and forwarding of both fields. The other local Paperclip seats share the package and load the change on their normal next spawn.

## Stage and install

- Keep the catalogue in report mode. Verify the current stop and cutover state and check for conflicting active work.
- Confirm the installed versions and preimage hashes against manifest.json. Verify all hashes from local reads on the target host. Abort on a mismatch. Apply the VM patch to a copy rooted at the installed runtime node_modules directory and the Windows patch to a copy of the MCP dist directory. The result should match all postimage hashes. Syntax-check each JavaScript file.
- Snapshot the five VM files and the one Windows file before modifying either host. Preserve ownership and mode on the VM. Write and verify the undo before installation. Recheck the copied files and idle-work gate immediately before restarting the existing Paperclip service.
- Install the VM artifacts first. Verify service and guard health, exact request acceptance and conflict behavior with an isolated synthetic fixture, and read back live hashes. Keep the Windows runtime untouched until that succeeds.
- Replace only the Windows MCP tool file. Check that the exact Codex hub route has no in-flight requests. Recycle only that route through the documented hub control and verify its advertised schema and guarded destination readback. Preserve existing sessions, account bindings and scheduler actions.
- Undo in reverse order. Restore the Windows file, recycle the Codex route, and verify it no longer advertises the exact field before reverting the VM files and restarting the service. This keeps the catalogue client's capability gate closed if the VM returns to an older validator.
- Record the live receipts and rollback locations on JOSA-1576. The release is independent of enabling the scheduled publisher, which needs the full pilot and its own activation checks.
