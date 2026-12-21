param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA "cozy-coach"),
    [string]$Repository = "https://github.com/michel-giehl/ValorantReplayParser"
)
$ErrorActionPreference = "Stop"
$src = Join-Path $InstallRoot "vrf-src"
$cli = Join-Path $InstallRoot "vrf-cli"
$dotnetDir = Join-Path $InstallRoot "dotnet"
$dotnet = Join-Path $dotnetDir "dotnet.exe"
$env:DOTNET_CLI_TELEMETRY_OPTOUT = "1"
$env:DOTNET_NOLOGO = "1"
$env:DOTNET_ROOT = $dotnetDir
New-Item -ItemType Directory -Force $InstallRoot | Out-Null

if (Test-Path (Join-Path $src ".git")) { git -C $src pull -q --ff-only } else { git clone -q $Repository $src }
if ($LASTEXITCODE) { throw "git failed" }
Write-Host "parser at $(git -C $src log --oneline -1)"

$version = (Get-Content (Join-Path $src "global.json") | ConvertFrom-Json).sdk.version
$major, $minor, $patch = $version.Split(".")
$band = "$major.$minor.$($patch[0])xx"
$have = if (Test-Path $dotnet) { & $dotnet --list-sdks } else { @() }
if (-not ($have | Where-Object { $_ -like "$major.$minor.$($patch[0])*" })) {
    $installer = Join-Path $InstallRoot "dotnet-install.ps1"
    Invoke-WebRequest https://dot.net/v1/dotnet-install.ps1 -OutFile $installer
    & $installer -Channel $band -InstallDir $dotnetDir | Out-Null
}

$suffix = [guid]::NewGuid().ToString("N")
$built = Join-Path $InstallRoot "vrf-cli.build-$suffix"
$previous = Join-Path $InstallRoot "vrf-cli.previous-$suffix"
& $dotnet build (Join-Path $src "src\CliReader\CliReader.csproj") -c Release -o $built -v quiet -nologo -nodeReuse:false -p:UseSharedCompilation=false -maxcpucount:2
if ($LASTEXITCODE -or -not (Test-Path -LiteralPath (Join-Path $built "CliReader.dll") -PathType Leaf)) { throw "build failed" }
if (Test-Path -LiteralPath $cli) { Move-Item -LiteralPath $cli -Destination $previous }
try {
    Move-Item -LiteralPath $built -Destination $cli
} catch {
    if ((Test-Path -LiteralPath $previous) -and -not (Test-Path -LiteralPath $cli)) {
        Move-Item -LiteralPath $previous -Destination $cli
    }
    throw
}
Write-Host "built $cli\CliReader.dll"
