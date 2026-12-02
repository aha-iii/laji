# Stream-upload a release asset without loading the file into memory.
# curl.exe --data-binary buffers whole file and OOMs on multi-GB assets.
# Usage: $env:GH_TOKEN = ... ; powershell -File upload-release-asset.ps1 -UploadUrl <url> -File <path>

param(
    [Parameter(Mandatory = $true)][string]$UploadUrl,
    [Parameter(Mandatory = $true)][string]$File
)

if (-not $env:GH_TOKEN) { throw "GH_TOKEN not set" }
$token = $env:GH_TOKEN
$env:GH_TOKEN = $null

Add-Type -AssemblyName System.Net.Http
$client = [System.Net.Http.HttpClient]::new()
$client.Timeout = [TimeSpan]::FromHours(2)
$client.DefaultRequestHeaders.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new("token", $token)

$stream = [System.IO.FileStream]::new($File, 'Open', 'Read')
$content = [System.Net.Http.StreamContent]::new($stream)
$content.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::new("application/zip")
$uri = $UploadUrl -replace '\{[?}].*$', ''
try {
    $resp = $client.PostAsync($uri, $content).GetAwaiter().GetResult()
    $body = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    if (-not $resp.IsSuccessStatusCode) { throw "HTTP $($_.StatusCode): $body" }
    ($body | ConvertFrom-Json) | Select-Object name, size, state, browser_download_url | Format-List
} finally {
    $stream.Dispose()
    $client.Dispose()
}
