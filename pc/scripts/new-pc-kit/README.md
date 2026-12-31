# New-PC Kit (Package 16, Task 43, JOSA-984)

Idempotent, secret-free bootstrapper for rebuilding Josh's Windows workstation in under 30 minutes on a clean machine or VM.

- **Default mode is dry-run.** Running `New-PcKit.ps1` without `-Apply` changes nothing.
- **Zero secrets.** Josh signs into Windows, 1Password Desktop, Google Drive, Tailscale, and GitHub personally. Runtime secrets are restored from 1Password on the new machine only.
- **Never run `-Apply` destructively on the live working PC.** Test only on a clean Windows VM.
- **Retiring the old PC** in the Hub is a later owner step after the new PC passes live verification and every cloud agent executes one harmless read-only command.

## Get the kit onto a new PC
A new PC has no git yet. In Windows PowerShell (this repository is public, so no sign-in is needed):
```powershell
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
Invoke-WebRequest -UseBasicParsing https://github.com/BigSimmo/agent-estate/archive/refs/heads/review-base.zip -OutFile "$env:USERPROFILE\estate.zip"
Expand-Archive "$env:USERPROFILE\estate.zip" "$env:USERPROFILE\estate-kit" -Force
cd "$env:USERPROFILE\estate-kit\agent-estate-review-base\pc\scripts\new-pc-kit"
```
If `winget` is not found, update "App Installer" in the Microsoft Store first.

- Approve each Windows admin prompt during installs.
- The private repositories need a GitHub sign-in. After the first `-Apply`, open a new PowerShell window, run `gh auth login` and `gh auth setup-git`, then run `-Apply` again.
- No D: drive: add `-RepoRoot "$env:USERPROFILE\Repos"`. Other estate scripts may still expect `D:\Repos`.

## Usage
```powershell
# Dry-run report (safe anywhere):
powershell -NoProfile -ExecutionPolicy Bypass -File .\New-PcKit.ps1 -Json

# Clean Windows VM only (after Josh signs into 1Password / Drive / GitHub):
powershell -NoProfile -ExecutionPolicy Bypass -File .\New-PcKit.ps1 -Apply
```

## Not covered by the kit (do by hand)
- Check that the disk-encryption (BitLocker) recovery key is listed in the Microsoft account before relying on the PC.
- Create the D: Dev Drive and the "Attach DevDrive at startup" task.
- Desktop apps and agent command-line tools (Claude, Codex, Gemini, Zotero).
- Scheduled tasks and settings folders. The kit only reports which of the ones in the manifest are missing; it registers and restores none.
- Node is pinned to one exact version in `manifest.example.json`; change it in the same pull request that moves the messaging service's Node lock.

## Test
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\test-new-pc-kit.ps1
```
