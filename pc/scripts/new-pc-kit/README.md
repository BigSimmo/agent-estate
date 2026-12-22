# New-PC Kit (Package 16, Task 43, JOSA-984)

Idempotent, secret-free bootstrapper for rebuilding Josh's Windows workstation in under 30 minutes on a clean machine or VM.

- **Default mode is dry-run.** Running `New-PcKit.ps1` without `-Apply` changes nothing.
- **Zero secrets.** Josh signs into Windows, 1Password Desktop, Google Drive, Tailscale, and GitHub personally. Runtime secrets are restored from 1Password on the new machine only.
- **Never run `-Apply` destructively on the live working PC.** Test only on a clean Windows VM.
- **Retiring the old PC** in the Hub is a later owner step after the new PC passes live verification and every cloud agent executes one harmless read-only command.

## Usage
```powershell
# Dry-run report (safe anywhere):
powershell -NoProfile -ExecutionPolicy Bypass -File .\New-PcKit.ps1 -Json

# Clean Windows VM only (after Josh signs into 1Password / Drive / GitHub):
powershell -NoProfile -ExecutionPolicy Bypass -File .\New-PcKit.ps1 -Apply
```

## Test
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\test-new-pc-kit.ps1
```
