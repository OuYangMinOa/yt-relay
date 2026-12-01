<#
Installs (or updates) the yt-relay worker on this Windows PC. The server then
downloads YouTube videos through this PC's network.

Needs Node.js 22 or newer; if it is missing this script installs the LTS with winget.

One line in PowerShell:
    $env:YT_RELAY_TOKEN = '<worker token>'; irm https://raw.githubusercontent.com/OuYangMinOa/yt-relay/main/install.ps1 | iex

Or download it and run:
    powershell -ExecutionPolicy Bypass -File install.ps1 -Token <worker token> [-Name <name shown on the server>]

Run it again to update (the token is kept). Remove with:
    yt-relay worker uninstall; npm uninstall -g yt-relay
#>
param(
    [string] $Token = $env:YT_RELAY_TOKEN,   # worker token from the server's secrets.env
    [string] $Hub   = $env:YT_RELAY_HUB,     # default: https://ouyang.app/yt-relay
    [string] $Name  = $env:YT_RELAY_NAME,    # default: this PC's name
    [string] $Ref   = 'main'                 # git branch or tag to install
)
$ErrorActionPreference = 'Stop'

function Get-NodeMajor {
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) { return 0 }
    return [int]((& $node.Source --version) -replace '^v(\d+).*', '$1')
}

if ((Get-NodeMajor) -lt 22) {
    if (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
        throw 'yt-relay needs Node.js 22 or newer: install the LTS from https://nodejs.org/ and run this again'
    }
    Write-Host '==> Installing Node.js LTS with winget'
    winget install --exact --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    if ((Get-NodeMajor) -lt 22) { throw 'Node.js was installed but is not on PATH yet: open a new PowerShell window and run this again' }
}

# npm.ps1 can be blocked by the execution policy; npm.cmd never is
$npm = (Get-Command npm.cmd).Source
$cli = Join-Path (& $npm root --global) 'yt-relay\bin\yt-relay.js'

if (Test-Path $cli) {
    Write-Host '==> Stopping the running worker'
    & node $cli worker uninstall
}

Write-Host "==> Installing yt-relay ($Ref)"
& $npm install --global --prefer-online --no-fund --no-audit "https://github.com/OuYangMinOa/yt-relay/archive/refs/heads/$Ref.tar.gz"
if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }

$setup = @('worker', 'setup')
if ($Token) { $setup += @('--token', $Token) }
if ($Hub)   { $setup += @('--hub', $Hub) }
if ($Name)  { $setup += @('--name', $Name) }
& node $cli @setup
if ($LASTEXITCODE -ne 0) { throw 'yt-relay worker setup failed' }

& node $cli worker install
if ($LASTEXITCODE -ne 0) { throw 'yt-relay worker install failed' }

Write-Host '==> Waiting for the worker to connect'
Start-Sleep -Seconds 15
& node $cli worker status
