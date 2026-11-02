<#
.SYNOPSIS
  Dev install/uninstall of exactly one NanoBIM Revit add-in lane into %APPDATA%\Autodesk\Revit\Addins\<Year>\.
.EXAMPLE
  ./revit-addin/scripts/install-dev.ps1 -Year 2024
  ./revit-addin/scripts/install-dev.ps1 -Year 2024 -Uninstall
#>
param(
    [Parameter(Mandatory)][ValidateSet('2022','2024','2025','2026','2027')][string]$Year,
    [ValidateSet('Debug','Release')][string]$Configuration = 'Release',
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Fail([string]$Message) {
    [Console]::Error.WriteLine("install-dev: $Message")
    exit 1
}

# Defense in depth: ValidateSet already rejects other years.
$SupportedYears = @('2022', '2024', '2025', '2026', '2027')
if ($SupportedYears -notcontains $Year) { Fail "UNSUPPORTED_VERSION: Revit $Year is not a supported lane." }

# Refuse while this year's Revit is running.
$revitPath = "C:\Program Files\Autodesk\Revit $Year\Revit.exe"
$running = @(Get-Process -Name Revit -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and ($_.Path -ieq $revitPath)
})
if ($running.Count -gt 0) { Fail "Revit $Year is running ($revitPath). Close it and retry." }

$addinsRoot = [IO.Path]::GetFullPath((Join-Path $env:APPDATA "Autodesk\Revit\Addins\$Year"))
$installDir = Join-Path $addinsRoot 'NanoBIM'
$addinFile  = Join-Path $addinsRoot 'NanoBIM.RevitAddin.addin'
$manifestName = 'nanobim-install.txt'

function Assert-UnderAddins([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    $prefix = $addinsRoot.TrimEnd('\') + '\'
    if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        Fail "refusing path outside $addinsRoot"
    }
    return $full
}
$installDir = Assert-UnderAddins $installDir
$addinFile  = Assert-UnderAddins $addinFile

# Files an install may place in NanoBIM\ (uninstall removes these plus the names recorded in the manifest).
$knownFiles = @(
    'NanoBIM.RevitAddin.dll', 'NanoBIM.RevitAddin.Core.dll',
    'System.Text.Json.dll', 'System.Memory.dll', 'Microsoft.Bcl.TimeProvider.dll',
    'Microsoft.Bcl.AsyncInterfaces.dll', 'System.Buffers.dll', 'System.Numerics.Vectors.dll',
    'System.Runtime.CompilerServices.Unsafe.dll', 'System.Threading.Tasks.Extensions.dll',
    'System.Text.Encodings.Web.dll', 'System.ValueTuple.dll', $manifestName
)

if ($Uninstall) {
    $names = @($knownFiles)
    $manifest = Join-Path $installDir $manifestName
    if (Test-Path -LiteralPath $manifest) {
        $names += @(Get-Content -LiteralPath $manifest | Where-Object { $_ -and $_ -notmatch '[\\/]' })
    }
    foreach ($name in ($names | Select-Object -Unique)) {
        $target = Join-Path $installDir $name
        if ((Test-Path -LiteralPath $target -PathType Leaf) -and ((Assert-UnderAddins $target) -eq [IO.Path]::GetFullPath($target))) {
            Remove-Item -LiteralPath $target -Force
        }
    }
    if (Test-Path -LiteralPath $addinFile -PathType Leaf) { Remove-Item -LiteralPath $addinFile -Force }
    if (Test-Path -LiteralPath $installDir -PathType Container) {
        if (@(Get-ChildItem -LiteralPath $installDir -Force).Count -eq 0) {
            Remove-Item -LiteralPath $installDir -Force
        } else {
            Write-Host "Kept ${installDir}: it still contains files that are not NanoBIM's."
        }
    }
    Write-Host "Uninstalled NanoBIM add-in for Revit $Year."
    exit 0
}

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$laneDir  = Join-Path $repoRoot "revit-addin\src\lanes\R$Year"
$csproj   = Join-Path $laneDir "NanoBIM.RevitAddin.R$Year.csproj"
if (-not (Test-Path -LiteralPath $csproj)) { Fail "lane project not found: $csproj" }

& dotnet build $csproj -c $Configuration
if ($LASTEXITCODE -ne 0) { Fail "dotnet build failed for the R$Year lane." }

$tfm = ([xml](Get-Content -LiteralPath $csproj -Raw)).Project.PropertyGroup.TargetFramework | Where-Object { $_ } | Select-Object -First 1
$outDir = Join-Path $laneDir "bin\$Configuration\$tfm"
if (-not (Test-Path -LiteralPath (Join-Path $outDir 'NanoBIM.RevitAddin.dll'))) { Fail "build output not found in $outDir" }

$files = @('NanoBIM.RevitAddin.dll', 'NanoBIM.RevitAddin.Core.dll')
if ($tfm -eq 'net48') {
    # Polyfill DLLs (System.Text.Json, System.Memory, Microsoft.Bcl.* and transitive deps) present in the output.
    $files += @(Get-ChildItem -LiteralPath $outDir -Filter '*.dll' -File |
        Where-Object { $_.Name -notlike 'RevitAPI*' -and $_.Name -ne 'AdWindows.dll' -and $files -notcontains $_.Name } |
        ForEach-Object { $_.Name })
}

New-Item -ItemType Directory -Force -Path $installDir | Out-Null
foreach ($name in $files) {
    if ($name -like 'RevitAPI*' -or $name -eq 'AdWindows.dll') { continue }
    Copy-Item -LiteralPath (Join-Path $outDir $name) -Destination (Join-Path $installDir $name) -Force
}
Set-Content -LiteralPath (Join-Path $installDir $manifestName) -Value $files -Encoding ASCII

$sharedManifest = Join-Path $repoRoot 'revit-addin\src\NanoBIM.RevitAddin.Shared\NanoBIM.RevitAddin.addin'
$xml = (Get-Content -LiteralPath $sharedManifest -Raw).Replace(
    '<Assembly>NanoBIM.RevitAddin.dll</Assembly>',
    '<Assembly>NanoBIM\NanoBIM.RevitAddin.dll</Assembly>')
if ($xml -notlike '*<Assembly>NanoBIM\NanoBIM.RevitAddin.dll</Assembly>*') { Fail 'shared manifest has no Assembly element to rewrite.' }
Set-Content -LiteralPath $addinFile -Value $xml -Encoding UTF8

$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $installDir 'NanoBIM.RevitAddin.dll')).Hash.ToLowerInvariant()
Write-Host "Installed NanoBIM add-in for Revit $Year ($Configuration, $tfm)."
Write-Host "sha256: $hash"
exit 0
