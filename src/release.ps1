param(
    [Parameter(Mandatory = $true)][string]$Version,
    [string]$Notes = "",
    [switch]$Publish
)

# Gorka release helper.
#   .\release.ps1 -Version 0.1.13            # bump versions and build the zip, nothing is pushed
#   .\release.ps1 -Version 0.1.13 -Publish   # also commit, tag, push and create the GitHub release
#
# Publishing is never implicit: without -Publish the script only prepares the
# working tree and src\dist\Gorka.zip for review.

$ErrorActionPreference = 'Stop'
$srcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $srcDir

function Find-DotNet {
    $candidates = @(
        (Join-Path $env:USERPROFILE '.dotnet8\dotnet.exe'),
        'dotnet'
    )
    foreach ($candidate in $candidates) {
        try {
            & $candidate --version 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { return $candidate }
        } catch { }
    }
    throw 'dotnet not found'
}

$dotnet = Find-DotNet
Write-Host "dotnet: $dotnet"

# Update info.json
$infoPath = Join-Path $srcDir 'info.json'
$info = Get-Content $infoPath -Raw -Encoding UTF8 | ConvertFrom-Json
$info.Version = $Version
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($infoPath, ($info | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)

# Update Gorka.csproj
$csprojPath = Join-Path $srcDir 'Gorka\Gorka.csproj'
$csproj = Get-Content $csprojPath -Raw -Encoding UTF8
$csproj = [regex]::Replace($csproj, '<Version>[^<]+</Version>', "<Version>$Version</Version>")
$csproj = [regex]::Replace($csproj, '<InformationalVersion>[^<]+</InformationalVersion>', "<InformationalVersion>$Version</InformationalVersion>")
[IO.File]::WriteAllText($csprojPath, $csproj, $utf8NoBom)

# Update releases.json
$releasesPath = Join-Path $root 'releases.json'
$releases = Get-Content $releasesPath -Raw -Encoding UTF8 | ConvertFrom-Json
$releases.Releases[0].Version = $Version
$releases.Releases[0].DownloadUrl = "https://github.com/Dekas28/Gorka/releases/download/v$Version/Gorka.zip"
[IO.File]::WriteAllText($releasesPath, ($releases | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)

# Check CHANGELOG has a section for this version
$changelogPath = Join-Path $srcDir 'CHANGELOG.md'
$changelog = Get-Content $changelogPath -Raw -Encoding UTF8
if ($changelog -notmatch [regex]::Escape("## [$Version]")) {
    Write-Warning "CHANGELOG.md has no '## [$Version]' section; add release notes before publishing."
}

# Build Release (also creates src\dist\Gorka.zip)
Push-Location $srcDir
try {
    & $dotnet build 'Gorka\Gorka.csproj' -c Release
    if ($LASTEXITCODE -ne 0) { throw 'Release build failed' }
} finally {
    Pop-Location
}

$zipPath = Join-Path $srcDir 'dist\Gorka.zip'
if (-not (Test-Path $zipPath)) { throw "Missing $zipPath" }
$zip = Get-Item $zipPath
Write-Host "Built $zipPath ($($zip.Length) bytes)"

if (-not $Publish) {
    Write-Host 'Prepared only. Review the changes, then re-run with -Publish to commit, tag and upload.'
    exit 0
}

# Publish: commit, tag, push, create release
$status = git -C $root status --porcelain
if (-not $status) {
    Write-Warning 'Working tree is clean; nothing to commit.'
}

git -C $root add -A
git -C $root commit -m "Release $Version"
git -C $root tag -f "v$Version"
git -C $root push origin main
if ($LASTEXITCODE -ne 0) { throw 'git push main failed' }
git -C $root push -f origin "v$Version"
if ($LASTEXITCODE -ne 0) { throw 'git push tag failed' }

if (-not $Notes) {
    $match = [regex]::Match($changelog, "(?s)## \[$([regex]::Escape($Version))\] - [^\r\n]*\r?\n(.*?)(?=\r?\n## \[|\z)")
    if ($match.Success) { $Notes = $match.Groups[1].Value.Trim() }
}
if (-not $Notes) { $Notes = "Gorka $Version" }

$credText = "protocol=https`nhost=github.com`n`n" | git credential fill 2>$null
$pass = ($credText | Where-Object { $_ -like 'password=*' } | Select-Object -First 1) -replace '^password=', ''
if (-not $pass) { throw 'No GitHub token in git credentials' }
$headers = @{
    Authorization = "Bearer $pass"
    Accept        = 'application/vnd.github+json'
    'User-Agent'  = 'gorka-release'
}
$body = @{ tag_name = "v$Version"; name = "Gorka $Version"; body = $Notes; draft = $false; prerelease = $false } | ConvertTo-Json -Depth 3
$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/Dekas28/Gorka/releases' -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
Write-Host "Release created: id=$($release.id) tag=$($release.tag_name)"

$uploadUrl = ($release.upload_url -replace '\{.*\}', '') + '?name=Gorka.zip'
$asset = Invoke-RestMethod -Uri $uploadUrl -Method Post -Headers $headers -ContentType 'application/octet-stream' -InFile $zipPath
Write-Host "Uploaded $($asset.name): $($asset.size) bytes, state=$($asset.state)"

$raw = (Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Dekas28/Gorka/main/releases.json' -UseBasicParsing).Content
Write-Host 'Raw releases.json:'
Write-Host $raw
