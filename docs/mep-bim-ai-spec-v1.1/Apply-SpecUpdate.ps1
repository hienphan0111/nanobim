param(
    [string]$TargetDirectory = 'D:\AI agents\NanoBIM\docs\mep-bim-ai-spec-v1',
    [switch]$Apply
)
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$targetRoot = (Resolve-Path -LiteralPath $TargetDirectory).Path.TrimEnd('\')
$payloadRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'mep-bim-ai-spec-v1')).Path
if ((Get-Item -LiteralPath $targetRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Target directory is a reparse point; choose the real directory.' }
function HashOf([string]$filePath) {
    if (Test-Path -LiteralPath $filePath -PathType Leaf) { return (Get-FileHash -LiteralPath $filePath -Algorithm SHA256).Hash.ToLowerInvariant() }
    return $null
}
$pending = @()
foreach ($item in $manifest.files) {
    if ($item.name -ne [IO.Path]::GetFileName($item.name) -or $item.name -match '[/\\:]') { throw 'Invalid filename in manifest.' }
    $destination = [IO.Path]::GetFullPath((Join-Path $targetRoot $item.name))
    if (-not $destination.StartsWith($targetRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Target path escapes the selected directory.' }
    if (Test-Path -LiteralPath $destination) {
        if ((Get-Item -LiteralPath $destination).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Target file is a reparse point: $($item.name)" }
    }
    $payloadPath = Join-Path $payloadRoot $item.name
    if ((HashOf $payloadPath) -ne $item.new_sha256) { throw "Package checksum mismatch: $($item.name)" }
    $current = HashOf $destination
    if ($current -eq $item.new_sha256) { continue }
    if ($current -ne $item.old_sha256) { throw "Source changed or missing: $($item.name). No files have been written; compare/merge first." }
    $pending += [PSCustomObject]@{name=$item.name; destination=$destination; payload=$payloadPath; before=$current; after=$item.new_sha256}
}
if ($pending.Count -eq 0) { Write-Output 'Already up to date. No changes needed.'; exit 0 }
Write-Output "Verified package and source. Files to update: $($pending.Count)"
if (-not $Apply) { Write-Output 'Check only. Run again with -Apply to back up and update this directory.'; exit 0 }
$backupName = (Split-Path -Leaf $targetRoot) + '.backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + ([guid]::NewGuid().ToString('N').Substring(0,8))
$backupRoot = Join-Path (Split-Path -Parent $targetRoot) $backupName
New-Item -ItemType Directory -Path $backupRoot | Out-Null
foreach ($entry in $pending) {
    if ($null -ne $entry.before) {
        Copy-Item -LiteralPath $entry.destination -Destination (Join-Path $backupRoot $entry.name)
        if ((HashOf (Join-Path $backupRoot $entry.name)) -ne $entry.before) { throw "Source changed during backup: $($entry.name). Update stopped before writing." }
    }
}
$written = @()
try {
    foreach ($entry in $pending) {
        if ((HashOf $entry.destination) -ne $entry.before) { throw "Source changed after preflight: $($entry.name)" }
        $written += $entry
        [IO.File]::WriteAllBytes($entry.destination, [IO.File]::ReadAllBytes($entry.payload))
        if ((HashOf $entry.destination) -ne $entry.after) { throw "Written checksum mismatch: $($entry.name)" }
    }
} catch {
    $originalError = $_
    $recovery = @()
    foreach ($entry in $written) {
        try {
            $current = HashOf $entry.destination
            if ($current -ne $entry.after -and $current -ne $entry.before) {
                $recovery += "Inspect manually (partial write or concurrent edit): $($entry.name)"
                continue
            }
            if ($null -eq $entry.before) {
                if (Test-Path -LiteralPath $entry.destination) { Remove-Item -LiteralPath $entry.destination -Force }
            } else {
                Copy-Item -LiteralPath (Join-Path $backupRoot $entry.name) -Destination $entry.destination -Force
            }
        } catch { $recovery += "Manual recovery needed: $($entry.name)" }
    }
    Write-Output "Update failed. Original files were backed up at: $backupRoot"
    $recovery | ForEach-Object { Write-Output $_ }
    throw $originalError
}
Write-Output "Updated $($written.Count) files to spec v1.1."
Write-Output "Backup: $backupRoot"
Write-Output 'Files outside the selected directory and the original review were left unchanged.'

