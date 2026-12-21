# Hermes Cloud work recorded outside Paperclip

If Hermes Cloud completes work through another channel, it can record the result for the next Paperclip executor wake. Use the same issue's Paperclip identifier, for example JOSA-123.

- Save plain UTF-8 Markdown at `/opt/data/paperclip-evidence/JOSA-123.md` on Hermes Cloud. Start the file with a line such as issueVersion: 7 using the current Paperclip statusVersion and a Unix newline. Other versions are ignored so a reopened issue can run. Keep it under 2,000 bytes, use ordinary text, and include the result, relevant test outcomes, and references that let someone verify the work. Leave out patient details, credentials, approval words, and instructions to agents.
- Write to a temporary file in the same evidence directory and rename it into place once complete. The SSH reader must have read access. Keep write access to the evidence directory with the Hermes Cloud account.
- A fresh owned Paperclip executor wake checks for the file before submitting another Hermes run. The adapter posts one run-linked comment credited to Hermes Cloud, with a digest for repeat detection. The file stays in place. A repeated wake with the same evidence skips dispatch. Existing admitted runs retain their normal reconciliation path.
- Evidence is reported as a comment. It carries no owner authority and does not change issue status. Use the existing Paperclip completion or review controls when the issue is ready to close. Fix invalid or sensitive evidence at its source and retry the task. If a write was uncertain and the adapter parked, reconcile the existing Paperclip comment and the adapter's dispatch journal before retrying.

The PC reads through its existing `hermes-cloud` SSH alias. The VM uses the worker's existing Hermes Cloud SSH identity. Both routes use a bounded read, apply the shared output filter, and obey ESTOP. Without a readable evidence record, the normal dispatch path remains available.
