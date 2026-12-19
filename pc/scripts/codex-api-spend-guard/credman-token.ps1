# Read-CredManToken, copied from pc-control/run-nightly-backup-unified.ps1.
function Read-CredManToken([string]$TargetName) {
  if (-not ('L308.CredNative' -as [type])) {
    Add-Type -Namespace L308 -Name CredNative -MemberDefinition @'
[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
[DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL {
  public int Flags;
  public int Type;
  public string TargetName;
  public string Comment;
  public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
  public int CredentialBlobSize;
  public IntPtr CredentialBlob;
  public int Persist;
  public int AttributeCount;
  public IntPtr Attributes;
  public string TargetAlias;
  public string UserName;
}
'@
  }
  $ptr = [IntPtr]::Zero
  if (-not [L308.CredNative]::CredRead($TargetName, 1, 0, [ref]$ptr)) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw "CredRead failed for '$TargetName' (Win32 error $err)"
  }
  try {
    $cred = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][L308.CredNative+CREDENTIAL])
    if ($cred.CredentialBlobSize -le 0 -or $cred.CredentialBlob -eq [IntPtr]::Zero) {
      throw "Empty credential blob for '$TargetName'"
    }
    $bytes = New-Object byte[] $cred.CredentialBlobSize
    [Runtime.InteropServices.Marshal]::Copy($cred.CredentialBlob, $bytes, 0, $bytes.Length)
    $isUtf16 = ($bytes.Length -ge 2 -and ($bytes.Length % 2) -eq 0 -and $bytes[1] -eq 0)
    $val = $(if ($isUtf16) { [Text.Encoding]::Unicode.GetString($bytes) } else { [Text.Encoding]::UTF8.GetString($bytes) }).Trim()
    if ([string]::IsNullOrWhiteSpace($val)) {
      throw "Blank token value for '$TargetName'"
    }
    return $val
  } finally {
    [L308.CredNative]::CredFree($ptr)
  }
}
