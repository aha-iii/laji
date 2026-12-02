param(
    [Parameter(Mandatory = $true)][string]$SourceDir
)
if (-not $env:GH_TOKEN) { throw "GH_TOKEN not set" }
$token = $env:GH_TOKEN
$env:GH_TOKEN = $null

$api = 'https://api.github.com/repos/13140983173/laji/contents/pluginhub/previews'
$headers = @{
    Authorization = "Bearer $token"
    'User-Agent'  = 'laji-publisher'
    Accept        = 'application/vnd.github+json'
}
$env:HTTP_PROXY = ''
$env:HTTPS_PROXY = ''
$env:ALL_PROXY = ''
[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Get-ChildItem $SourceDir -File | ForEach-Object {
    $name = $_.Name
    $bytes = [System.IO.File]::ReadAllBytes($_.FullName)
    $sha = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
    $existing = $null
    try { $existing = Invoke-RestMethod -Uri "$api/$name" -Headers $headers -TimeoutSec 60 } catch {}
    $body = @{ message = "pluginhub: preview media $name"; content = [Convert]::ToBase64String($bytes); branch = 'main' }
    if ($existing) {
        if ($existing.sha -eq $sha) { Write-Host "skip (same): $name"; return }
        $body['sha'] = $existing.sha
    }
    $res = Invoke-RestMethod -Uri "$api/$name" -Method PUT -Headers $headers -Body ($body | ConvertTo-Json) -ContentType 'application/json' -TimeoutSec 120
    Write-Host ("uploaded: {0} -> {1} ({2} bytes)" -f $name, $res.commit.sha.Substring(0, 8), $_.Length)
}
