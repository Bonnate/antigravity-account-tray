$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $response = $null
    switch ($request.action) {
        'protect' {
            $bytes = [Convert]::FromBase64String($request.data)
            try { $response = @{ data = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')) } }
            finally { [Array]::Clear($bytes, 0, $bytes.Length) }
        }
        'unprotect' {
            $bytes = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($request.data), $null, 'CurrentUser')
            try { $response = @{ data = [Convert]::ToBase64String($bytes) } }
            finally { [Array]::Clear($bytes, 0, $bytes.Length) }
        }
        'read-zip' {
            $archive = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($request.path))
            try {
                if ($archive.Entries.Count -gt 100000) { throw 'Archive entry limit exceeded' }
                $seen = @{}
                $files = @{}
                $desktopProfiles = @{}
                foreach ($entry in $archive.Entries) {
                    $name = $entry.FullName.Replace('\', '/')
                    if ($name.StartsWith('/') -or $name -match '(^|/)\.\.(/|$)|:' -or $name.Contains([char]0)) { throw 'Unsafe archive path' }
                    if ($seen.ContainsKey($name)) { throw 'Duplicate archive path' }
                    $seen[$name] = $true
                    if ($name -match '^profiles/([^/]+)/(.+)$' -and $Matches[2] -notmatch '^(token\.json|oauth_creds\.json|keychain\.txt|credential\.blob|last_used\.txt|profile\.json)$') { $desktopProfiles[$Matches[1]] = $true }
                    if ($name -notmatch '^(manifest\.json|aliases\.json|cli-state\.json|(?:cli-profiles|profiles)/[^/]+/(token\.json|oauth_creds\.json|keychain\.txt|credential\.blob|last_used\.txt|profile\.json))$') { continue }
                    if ($entry.Length -gt 2097152) { throw 'Credential entry limit exceeded' }
                    $stream = $entry.Open()
                    $memory = New-Object IO.MemoryStream
                    try { $stream.CopyTo($memory); $files[$name] = [Convert]::ToBase64String($memory.ToArray()) }
                    finally { $stream.Dispose(); $memory.Dispose() }
                }
                $response = @{ files = $files; desktopProfiles = @($desktopProfiles.Keys) }
            } finally { $archive.Dispose() }
        }
        'append-zip' {
            $archive = [IO.Compression.ZipFile]::Open([IO.Path]::GetFullPath($request.path), [IO.Compression.ZipArchiveMode]::Update)
            try {
                foreach ($property in $request.files.PSObject.Properties) {
                    if ($property.Name -notmatch '^(cli-state\.json|cli-profiles/[^/]+/(token\.json|oauth_creds\.json|last_used\.txt))$' -or $property.Name -match '(^|/)\.\.(/|$)|:') { throw 'Unsafe backup entry' }
                    if ($archive.GetEntry($property.Name)) { throw 'Backup entry already exists' }
                }
                foreach ($property in $request.files.PSObject.Properties) {
                    $entry = $archive.CreateEntry($property.Name)
                    $out = $entry.Open()
                    $bytes = [Convert]::FromBase64String($property.Value)
                    try { $out.Write($bytes, 0, $bytes.Length) }
                    finally { $out.Dispose(); [Array]::Clear($bytes, 0, $bytes.Length) }
                }
            } finally { $archive.Dispose() }
            $response = @{ written = $true }
        }
        'write-zip' {
            # CreateNew preserves an existing export; callers choose a new name.
            $stream = [IO.File]::Open([IO.Path]::GetFullPath($request.path), 'CreateNew', 'Write', 'None')
            $archive = New-Object IO.Compression.ZipArchive($stream, [IO.Compression.ZipArchiveMode]::Create, $true)
            try {
                foreach ($property in $request.files.PSObject.Properties) {
                    $entry = $archive.CreateEntry($property.Name)
                    $out = $entry.Open()
                    $bytes = [Convert]::FromBase64String($property.Value)
                    try { $out.Write($bytes, 0, $bytes.Length) }
                    finally { $out.Dispose(); [Array]::Clear($bytes, 0, $bytes.Length) }
                }
            } finally { $archive.Dispose(); $stream.Dispose() }
            $response = @{ written = $true }
        }
        default { throw 'Unsupported action' }
    }
    [Console]::Out.Write(($response | ConvertTo-Json -Depth 20 -Compress))
} catch {
    # Parse/decryption exceptions can contain credential text. Return no exception body.
    [Console]::Error.Write('Profile operation failed (invalid archive, credentials, permissions, or existing destination).')
    exit 1
}
