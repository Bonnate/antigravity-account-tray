param([Parameter(Mandatory=$true)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
public static class DesktopAuthFingerprint {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct Credential {
    public int Flags, Type; public string TargetName, Comment; public long LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist, AttributeCount;
    public IntPtr Attributes; public string TargetAlias, UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredReadW(string name, int type, int flags, out IntPtr value);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr value);
  public static string Hash() {
    IntPtr pointer;
    if (!CredReadW("gemini:antigravity", 1, 0, out pointer)) return "absent";
    try {
      var value = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
      byte[] bytes = new byte[value.CredentialBlobSize];
      Marshal.Copy(value.CredentialBlob, bytes, 0, bytes.Length);
      try { using(var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", ""); }
      finally { Array.Clear(bytes, 0, bytes.Length); }
    } finally { CredFree(pointer); }
  }
}
'@
$sourceRoot = Join-Path $env:APPDATA 'Antigravity'
$files = @((Join-Path $sourceRoot 'active_profile.txt'), (Join-Path $PSScriptRoot '..\..\aliases.json'))
$profiles = Join-Path $sourceRoot 'Profiles'
if (Test-Path -LiteralPath $profiles) {
    $files += @(Get-ChildItem -LiteralPath $profiles -Recurse -File | Where-Object { $_.Name -in @('credential.blob','token.json','keychain.txt','last_used.txt') } | ForEach-Object FullName)
}
$hashes = @{}
foreach ($file in $files) { if (Test-Path -LiteralPath $file) { $hashes[[IO.Path]::GetFullPath($file)] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash } }
$snapshot = @{ credentialFingerprint = [DesktopAuthFingerprint]::Hash(); files = $hashes }
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($OutputPath))) | Out-Null
[IO.File]::WriteAllText([IO.Path]::GetFullPath($OutputPath), ($snapshot | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
Write-Host "Saved desktop auth fingerprint and $($hashes.Count) source file fingerprints."
