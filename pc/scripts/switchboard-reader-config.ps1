function New-ReaderConfigAcl([string]$Sid) {
    if ($Sid -cnotmatch '\AS-1-5-87(?:-[0-9]{1,10}){5}\z' -or
        [Security.Principal.SecurityIdentifier]::new($Sid).Value -cne $Sid) {
        throw 'Expected a canonical task SID'
    }
    # Raw masks preserve ReadPermissions alone for OWNER RIGHTS. Allow rules
    # built with FileSystemAccessRule would also grant Synchronize.
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetSecurityDescriptorSddlForm(
        "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;$Sid)(A;OICI;0x20000;;;S-1-3-4)")
    return $acl
}
