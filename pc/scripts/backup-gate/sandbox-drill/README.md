# Sandbox drill kit

Runs the real restore drill inside **Windows Sandbox**, a throwaway copy of Windows that is deleted when you close it. Use it for the 45-minute "sit with me" drill, or any time you want to prove the backups open on a clean machine with none of your own tools.

Needs Windows 10/11 Pro or Enterprise with "Windows Sandbox" switched on (Windows Features), and internet.

## Before the first run (once, on your PC)

1. Open `drill.wsb` in a text editor and change `HostFolder` to the full path of this `sandbox-drill` folder.
2. **Pin the downloads.** Open `sandbox-drill.ps1` and look at the `$Pinned` table at the top. Each tool has a URL and a SHA-256 fingerprint. A fingerprint of `FILL-ME` means "not checked": **the script refuses to run** until all three are filled in (it stops before downloading anything).
   - Node: filled in (copied from nodejs.org's `SHASUMS256.txt` for v24.24.0). Re-check it yourself.
   - MinGit and age: **still `FILL-ME`**. Open each release page (git-for-windows and FiloSottile/age on GitHub), confirm the URL in the table is the version you want, and copy the fingerprint from the release page. If the release page shows none, download the file on your PC and run `Get-FileHash -Algorithm SHA256 <file>`.

## Each drill

1. Double-click `drill.wsb`. A PowerShell window opens in the sandbox and asks questions in order.
2. **Step 1:** paste a GitHub read-only token for `BigSimmo/agent-estate`. Typing is hidden; it is kept in memory only.
3. **Step 2:** in the sandbox's Edge, download your newest backup files into `Downloads\drill` (the window shows the exact path), then press Enter.
4. **Step 3:** type or paste each key when asked (only for the kinds you downloaded). Several-line keys: paste, then press Enter on an empty line.
5. The result prints as counts only (files restored per kind, OK/FAILED). Close the sandbox window to throw everything away.

## What it never does

- Keys are never written to disk or put on a command line; they are given only to the one drill program through its private environment, then cleared.
- Nothing is posted to the hub from the sandbox (no hub token is handed over). Record the result by hand, or run the monthly task on the PC.
- The kit folder is mapped **read-only**.
