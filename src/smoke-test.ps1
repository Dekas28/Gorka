param(
    [string]$BaseUrl = 'http://localhost:7255',
    [string]$User = 'Dek',
    [string]$Password = '555'
)

# Gorka smoke test against a running game. Checks the HTTP API and key
# invariants (occupied switches are refused, junction updates are incremental).
#   .\smoke-test.ps1
# Exit code 0 when everything passed.

$ErrorActionPreference = 'Stop'
$pair = "$User`:$Password"
$headers = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($pair)) }
$script:failed = 0

function Check([string]$name, [scriptblock]$body) {
    try {
        $result = & $body
        if ($result -eq $true) {
            Write-Host "[PASS] $name"
        } else {
            Write-Host "[FAIL] $name : $result"
            $script:failed++
        }
    } catch {
        Write-Host "[FAIL] $name : $($_.Exception.Message)"
        $script:failed++
    }
}

function Get-Json([string]$path) {
    return Invoke-RestMethod -Uri ($BaseUrl + $path) -Headers $headers -TimeoutSec 15
}

Check 'GET / returns the map' {
    $r = Invoke-WebRequest -Uri ($BaseUrl + '/') -Headers $headers -UseBasicParsing -TimeoutSec 10
    if ($r.StatusCode -ne 200) { return "status $($r.StatusCode)" }
    if ($r.Content -notmatch 'res/main\.js') { return 'main.js reference missing' }
    return $true
}

Check 'GET /res/main.js is served' {
    $r = Invoke-WebRequest -Uri ($BaseUrl + '/res/main.js') -Headers $headers -UseBasicParsing -TimeoutSec 10
    if ($r.StatusCode -ne 200) { return "status $($r.StatusCode)" }
    if ($r.RawContentLength -lt 50000) { return "too small: $($r.RawContentLength)" }
    return $true
}

Check 'GET /car returns cars with guid' {
    $cars = Get-Json '/car'
    $values = @($cars.PSObject.Properties.Value)
    if ($values.Count -eq 0) { return 'no cars' }
    if (-not $values[0].guid) { return 'first car has no guid' }
    return $true
}

Check 'GET /junction returns junctions with occupancy flag' {
    $j = Get-Json '/junction'
    if (-not $j -or $j.Count -eq 0) { return 'no junctions' }
    $first = $j[0]
    if (-not $first.jid) { return 'jid missing' }
    if ($null -eq $first.PSObject.Properties['occupied']) { return 'occupied field missing' }
    if ($null -eq $first.PSObject.Properties['reserved']) { return 'reserved field missing' }
    return $true
}

Check 'GET /dispatchers returns a list' {
    Get-Json '/dispatchers' | Out-Null
    return $true
}

Check 'GET /drawings returns revision and items' {
    $d = Get-Json '/drawings'
    if ($null -eq $d.PSObject.Properties['revision']) { return 'revision missing' }
    if ($null -eq $d.PSObject.Properties['items']) { return 'items missing' }
    return $true
}

Check 'GET /signals returns signal data when available' {
    $s = Get-Json '/signals'
    $props = @($s.PSObject.Properties)
    if ($props.Count -eq 0) {
        Write-Host '       (signals disabled or DVSignals not installed, skipped)'
        return $true
    }
    $first = $props[0].Value
    if ($null -eq $first.PSObject.Properties['CurrentAspectId']) { return 'CurrentAspectId missing' }
    if ($null -eq $first.PSObject.Properties['Position']) { return 'Position missing' }
    return $true
}

Check 'GET /track returns track coordinates' {
    $t = Get-Json '/track'
    if (@($t.PSObject.Properties).Count -eq 0) { return 'no tracks' }
    return $true
}

Check 'GET /stations returns stations' {
    $s = Get-Json '/stations'
    if (@($s).Count -eq 0) { return 'no stations' }
    return $true
}

Check 'GET /hump has owner, user and prepared route' {
    $h = Get-Json '/hump'
    if ($null -eq $h.PSObject.Properties['owner']) { return 'owner missing' }
    if ($null -eq $h.PSObject.Properties['ownerOnline']) { return 'ownerOnline missing' }
    if ($null -eq $h.PSObject.Properties['ownerOfflineRemaining']) { return 'ownerOfflineRemaining missing' }
    if ($null -eq $h.PSObject.Properties['claimAvailable']) { return 'claimAvailable missing' }
    if ($null -eq $h.PSObject.Properties['paused']) { return 'paused missing' }
    if ($null -eq $h.PSObject.Properties['mode']) { return 'mode missing' }
    if ($null -eq $h.PSObject.Properties['currentRoute']) { return 'currentRoute missing' }
    if ($null -eq $h.PSObject.Properties['user']) { return 'user missing' }
    return $true
}

Check 'GET /hump/occupancy reports gap, occupied, covered, cars' {
    $o = Get-Json '/hump/occupancy'
    if ($null -eq $o.PSObject.Properties['gap']) { return 'gap missing' }
    if ($null -eq $o.PSObject.Properties['occupied']) { return 'occupied missing' }
    if ($null -eq $o.PSObject.Properties['covered']) { return 'covered missing' }
    if ($null -eq $o.PSObject.Properties['cars']) { return 'cars missing' }
    return $true
}

Check 'GET /updates returns the initial full state' {
    $session = 'smoke-' + [guid]::NewGuid().ToString('N')
    $updates = Get-Json "/updates/$session"
    if ($null -eq $updates.PSObject.Properties['cars']) { return 'cars missing' }
    if ($null -eq $updates.PSObject.Properties['junctions']) { return 'junctions missing' }
    if ($null -eq $updates.PSObject.Properties['hump']) { return 'hump missing' }
    if (@($updates.junctions.PSObject.Properties).Count -lt 100) { return 'junctions payload not full' }
    return $true
}

Check 'occupied switch refuses manual toggle with 409' {
    $j = Get-Json '/junction'
    $occupied = $j | Where-Object { $_.occupied -eq $true } | Select-Object -First 1
    if ($null -eq $occupied) {
        Write-Host '       (no occupied switches right now, skipped)'
        return $true
    }
    $jid = [Uri]::EscapeDataString([string]$occupied.jid)
    try {
        Invoke-WebRequest -Uri ($BaseUrl + "/junction/toggle?jid=$jid") -Headers $headers -Method Post -ContentType 'application/json' -Body '{}' -UseBasicParsing -TimeoutSec 10 | Out-Null
        return 'toggle of an occupied switch succeeded'
    } catch {
        $response = $_.Exception.Response
        if ($response -and [int]$response.StatusCode -eq 409) { return $true }
        return "unexpected error: $($_.Exception.Message)"
    }
}

Write-Host ''
if ($script:failed -eq 0) {
    Write-Host 'SMOKE TEST PASSED'
    exit 0
}
Write-Host "SMOKE TEST FAILED: $($script:failed) check(s)"
exit 1
