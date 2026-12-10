#Requires -Version 7.4
param(
    [ValidateSet('start', 'stop', 'status')]
    [string] $Action = 'start',
    [ValidateSet('center', 'source', 'all')]
    [string] $Target = 'all'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$devRoot = Join-Path $repo '.magpie-dev'
$webKeyPath = Join-Path $devRoot 'web-key.txt'
$profiles = @(
    @{ Role = 'center'; Root = Join-Path $devRoot 'center'; Web = 3498; Gateway = 3499; Service = 3497; Ingest = 3500 }
    @{ Role = 'source'; Root = Join-Path $devRoot 'source'; Web = 3508; Gateway = 3509; Service = 3507; Ingest = $null }
) | Where-Object { $Target -eq 'all' -or $_.Role -eq $Target }

function Get-DevHost($profile) {
    $path = Join-Path $profile.Root 'process.json'
    if (!(Test-Path -LiteralPath $path)) { return }
    $saved = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $process = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
    if ($process -and $process.Path -eq $saved.executable -and
        [string]$process.StartTime.ToUniversalTime().Ticks -eq $saved.started) {
        return $process
    }
}

function Get-DevPorts($profile) {
    $profile.Web
    $profile.Gateway
    $profile.Service
    if ($profile.Ingest) { $profile.Ingest }
}

function Get-DevWebKey {
    if (!(Test-Path -LiteralPath $webKeyPath)) {
        New-Item -ItemType Directory -Force -Path $devRoot | Out-Null
        $value = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24)).ToLowerInvariant()
        Set-Content -LiteralPath $webKeyPath -Value $value -Encoding utf8NoBOM -NoNewline
    }
    $value = (Get-Content -LiteralPath $webKeyPath -Raw).Trim()
    if ($value -notmatch '^[a-zA-Z0-9._~-]{16,}$') { throw 'Invalid local development Web key file.' }
    return $value
}

function New-DevEnvironment($profile) {
    $paths = @{
        USERPROFILE = 'home'; HOME = 'home'; APPDATA = 'roaming'; LOCALAPPDATA = 'local'
        XDG_CONFIG_HOME = 'config'; XDG_CACHE_HOME = 'cache'; XDG_DATA_HOME = 'data'
        XDG_STATE_HOME = 'state'; XDG_RUNTIME_DIR = 'runtime'; TEMP = 'tmp'; TMP = 'tmp'; TMPDIR = 'tmp'
        CODEX_HOME = 'home/.codex'; CODEX_SQLITE_HOME = 'home/.codex'; CLAUDE_CONFIG_DIR = 'home/.claude'
        COPILOT_HOME = 'home/.copilot'; GEMINI_CLI_HOME = 'home/.gemini'
    }
    $environment = @{
        MAGPIE_ADDR = "127.0.0.1:$($profile.Gateway)"
        MAGPIE_NO_ACCOUNTS = '1'
        MAGPIE_TEST_SANDBOX = $profile.Root
        MAGPIE_BUN = $magpieBun
        MAGPIE_WEB_KEY = $devWebKey
        OPENCODE_CONFIG = $null
        OPENCODE_CONFIG_DIR = $null
        PI_CODING_AGENT_DIR = $null
        PI_CODING_AGENT_SESSION_DIR = $null
    }
    foreach ($name in $paths.Keys) {
        $path = Join-Path $profile.Root $paths[$name]
        New-Item -ItemType Directory -Force -Path $path | Out-Null
        $environment[$name] = $path
    }
    return $environment
}

function Invoke-DevMagpie($environment, [string[]] $arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new($magpieCli)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($name in $environment.Keys) {
        if ($null -eq $environment[$name]) { $null = $info.Environment.Remove($name) }
        else { $info.Environment[$name] = $environment[$name] }
    }
    foreach ($argument in $arguments) { $info.ArgumentList.Add($argument) }
    $process = [Diagnostics.Process]::Start($info)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(120000)) {
            $process.Kill($true)
            throw "Magpie $($arguments[0]) timed out."
        }
        $stdout = $output.GetAwaiter().GetResult()
        $stderr = $errors.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) {
            $log = Join-Path $environment.MAGPIE_TEST_SANDBOX 'cli.err.log'
            $stderr | Set-Content -LiteralPath $log -Encoding utf8NoBOM
            throw "Magpie $($arguments[0]) failed (exit $($process.ExitCode)). See $log."
        }
        return $stdout.Trim()
    } finally { $process.Dispose() }
}

function Initialize-DevProfile($profile, $environment) {
    $file = Join-Path $environment.XDG_CONFIG_HOME 'magpie/plugins.json'
    $entry = if (Test-Path -LiteralPath $file) {
        (Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable).plugins |
            Where-Object { $_.spec -eq $repo }
    }
    if (!$entry) {
        $null = Invoke-DevMagpie $environment @('accounts', 'discovery', 'off')
        $null = Invoke-DevMagpie $environment @('plugin', 'add', $repo)
        $entry = (Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable).plugins |
            Where-Object { $_.spec -eq $repo }
        if (!$entry) { throw "Local plugin registration missing for $($profile.Role)." }
    }
    $options = $entry.options
    if (!$options -or !$options.role) {
        $options = @{
            schema = 2; enabled = $true; role = $profile.Role
            configRevision = [guid]::NewGuid().ToString()
            servicePort = $profile.Service
        }
        $options[$profile.Role] = if ($profile.Ingest) { @{ ingestPort = $profile.Ingest } } else { @{} }
    } elseif ($options.servicePort -eq $profile.Service) {
        return
    } else {
        $options.servicePort = $profile.Service
    }
    $null = Invoke-DevMagpie $environment @('plugin', 'options', $repo, ($options | ConvertTo-Json -Depth 20 -Compress))
    $saved = (Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable).plugins |
        Where-Object { $_.spec -eq $repo }
    if ($saved.options.servicePort -ne $profile.Service -or $saved.options.role -ne $options.role) {
        throw "Plugin options readback failed for $($profile.Role)."
    }
}

function Wait-DevHost($profile, $process) {
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    do {
        if ($process.HasExited) { throw "Magpie $($profile.Role) exited. See $($profile.Root)/web.err.log." }
        $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalPort -in @($profile.Web, $profile.Gateway, $profile.Service) })
        $owned = @($listeners | Where-Object OwningProcess -EQ $process.Id)
        $service = $listeners | Where-Object LocalPort -EQ $profile.Service | Select-Object -First 1
        if ($profile.Web -in $owned.LocalPort -and $profile.Gateway -in $owned.LocalPort -and $service) {
            $worker = Get-CimInstance Win32_Process -Filter "ProcessId = $($service.OwningProcess)"
            if ($worker.ParentProcessId -eq $process.Id) {
                if ($worker.ExecutablePath -ne $magpieBun) { throw "Unexpected Bun executable for $($profile.Role)." }
                try {
                    $status = Invoke-RestMethod "http://127.0.0.1:$($profile.Service)/api/status" -TimeoutSec 2 -NoProxy
                    if ($status.schema -eq 'magpie-usage-hub/status-v1') { return }
                } catch { }
            }
        }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Magpie $($profile.Role) did not become ready. See $($profile.Root)/web.err.log."
}

function Stop-DevHost($process) {
    if ($process -and !$process.HasExited) {
        $process.Kill($true)
        if (!$process.WaitForExit(10000)) { throw "Magpie PID $($process.Id) did not stop." }
    }
}

if ($Action -eq 'start') {
    $magpieCli = (Get-Command magpie -CommandType Application | Select-Object -First 1).Source
    $install = Split-Path -Parent $magpieCli
    $magpieExe = Join-Path $install 'magpie.exe'
    if (!(Test-Path -LiteralPath $magpieExe) -or (Test-Path -LiteralPath (Join-Path $install 'data')) -or
        (Test-Path -LiteralPath (Join-Path $install '.portable'))) {
        throw 'An installed Windows Magpie is required for isolated development.'
    }
    $bunPin = Select-String -LiteralPath (Join-Path $repo 'mise.toml') -Pattern '^\s*bun\s*=\s*"(\d+\.\d+\.\d+)"\s*$' | Select-Object -First 1
    if (!$bunPin) { throw 'Bun version is not pinned in mise.toml.' }
    $expectedBunVersion = $bunPin.Matches[0].Groups[1].Value
    $magpieBun = $env:MAGPIE_BUN
    if (!$magpieBun) {
        Push-Location -LiteralPath $repo
        try {
            $magpieBun = (& mise which bun).Trim()
            if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the project Bun from mise.' }
        } finally { Pop-Location }
    }
    if (!$magpieBun -or !(Test-Path -LiteralPath $magpieBun -PathType Leaf)) { throw "Bun $expectedBunVersion is required. Set MAGPIE_BUN to the matching executable." }
    $magpieBun = (Resolve-Path -LiteralPath $magpieBun).Path
    $actualBunVersion = (& $magpieBun --version).Trim()
    if ($LASTEXITCODE -ne 0 -or $actualBunVersion -ne $expectedBunVersion) { throw "Expected Bun $expectedBunVersion, got $actualBunVersion." }
    $pending = @($profiles | Where-Object { !(Get-DevHost $_) })
    $ports = @($pending | ForEach-Object { Get-DevPorts $_ })
    $occupied = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -In $ports)
    if ($occupied.Count) { throw "Development ports already in use: $($occupied.LocalPort -join ', ')." }
    if ($pending.Count) { $devWebKey = Get-DevWebKey }
    $started = @()
    try {
        foreach ($profile in $pending) {
            $environment = New-DevEnvironment $profile
            $version = Invoke-DevMagpie $environment @('--version')
            Initialize-DevProfile $profile $environment
            $webArguments = @('web', '--addr', "127.0.0.1:$($profile.Web)", '--gateway')
            if ($env:ORCA_CLI_COMMAND) { $webArguments += '--no-open' }
            $process = Start-Process -FilePath $magpieExe -ArgumentList $webArguments `
                -Environment $environment -WindowStyle Hidden -PassThru `
                -RedirectStandardOutput (Join-Path $profile.Root 'web.out.log') `
                -RedirectStandardError (Join-Path $profile.Root 'web.err.log')
            $started += $process
            @{ pid = $process.Id; executable = $magpieExe; started = [string]$process.StartTime.ToUniversalTime().Ticks } |
                ConvertTo-Json | Set-Content -LiteralPath (Join-Path $profile.Root 'process.json') -Encoding utf8NoBOM
            Wait-DevHost $profile $process
            Write-Host "Started $($profile.Role) ($version). Web key file: $webKeyPath"
        }
    } catch {
        foreach ($process in $started) { Stop-DevHost $process }
        throw
    }
} elseif ($Action -eq 'stop') {
    foreach ($profile in $profiles) { Stop-DevHost (Get-DevHost $profile) }
}

foreach ($profile in $profiles) {
    $process = Get-DevHost $profile
    [pscustomobject]@{
        Role = $profile.Role; Running = [bool]$process; PID = $process.Id
        Web = "http://127.0.0.1:$($profile.Web)/"; Gateway = $profile.Gateway; Service = $profile.Service
    }
}
