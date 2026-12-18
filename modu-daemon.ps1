param(
    [ValidateSet('start', 'stop', 'restart', 'status')]
    [string]$Action = 'status',

    [ValidateSet('all', 'api', 'web')]
    [string]$Target = 'all',

    [switch]$Force,

    [switch]$OpenBrowser
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$Services = @{
    api = [pscustomobject]@{
        Key     = 'api'
        Label   = 'modu-api 로컬 서버'
        Port    = 18765
        Url     = 'http://127.0.0.1:18765/v1'
        Args    = @('.\modu.mjs', 'serve')
        Pattern = 'modu\.mjs'
        OutLog  = Join-Path $PSScriptRoot 'modu-api.log'
        ErrLog  = Join-Path $PSScriptRoot 'modu-api.err.log'
    }
    web = [pscustomobject]@{
        Key     = 'web'
        Label   = '웹 UI 서버'
        Port    = 18766
        Url     = 'http://127.0.0.1:18766'
        Args    = @('.\web\server.mjs')
        Pattern = 'web[\\/]server\.mjs'
        OutLog  = Join-Path $PSScriptRoot 'modu-web.log'
        ErrLog  = Join-Path $PSScriptRoot 'modu-web.err.log'
    }
}

function Get-TargetKeys {
    param(
        [string]$SelectedTarget,
        [string]$Order = 'start'
    )

    if ($SelectedTarget -eq 'api') { return @('api') }
    if ($SelectedTarget -eq 'web') { return @('web') }
    if ($Order -eq 'stop') { return @('web', 'api') }
    return @('api', 'web')
}

function Get-DaemonProcess {
    param(
        [Parameter(Mandatory = $true)]
        [pscustomobject]$Service
    )

    $conns = Get-NetTCPConnection -LocalPort $Service.Port -State Listen -ErrorAction SilentlyContinue
    if (-not $conns) {
        return $null
    }

    $pids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($procId in $pids) {
        if ($procId -le 0) { continue }
        $proc = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
        if (-not $proc) { continue }

        $cmdLine = ''
        if ($null -ne $proc.CommandLine) {
            $cmdLine = [string]$proc.CommandLine
        }
        $isNode = ($proc.Name -match '^node(\.exe)?$')
        $isMatch = ($isNode -and ($cmdLine -match $Service.Pattern))

        return [pscustomobject]@{
            Pid         = [int]$procId
            ProcessName = [string]$proc.Name
            CommandLine = $cmdLine
            Matched     = $isMatch
        }
    }

    return $null
}

function Get-ApiHealth {
    $apiKeyPath = Join-Path $PSScriptRoot '.api-key'
    if (-not (Test-Path -LiteralPath $apiKeyPath)) {
        return $null
    }

    $apiKey = (Get-Content -LiteralPath $apiKeyPath -Raw -Encoding UTF8).Trim()
    if (-not $apiKey) {
        return $null
    }

    try {
        return Invoke-RestMethod -Uri 'http://127.0.0.1:18765/health' -Headers @{ Authorization = "Bearer $apiKey" } -TimeoutSec 2
    }
    catch {
        return $null
    }
}

function Start-Daemon {
    param(
        [Parameter(Mandatory = $true)]
        [pscustomobject]$Service
    )

    $existing = Get-DaemonProcess -Service $Service
    if ($null -ne $existing) {
        if ($existing.Matched) {
            Write-Host "[유지] $($Service.Label)가 이미 실행 중입니다 (PID: $($existing.Pid), 포트: $($Service.Port))." -ForegroundColor Cyan
            return
        }
        throw "$($Service.Port)번 포트를 다른 프로그램($($existing.ProcessName), PID: $($existing.Pid))이 사용 중입니다."
    }

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        throw 'node 실행 파일을 찾을 수 없습니다. Node.js 22 이상이 설치되어 있는지 확인하세요.'
    }

    Write-Host "[시작] $($Service.Label) 실행 중 ($($Service.Url))..." -ForegroundColor Cyan
    $proc = Start-Process -FilePath $nodeCmd.Source -ArgumentList $Service.Args -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput $Service.OutLog -RedirectStandardError $Service.ErrLog -PassThru

    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 250
        $live = Get-DaemonProcess -Service $Service
        if ($null -ne $live -and $live.Matched) {
            Write-Host "[완료] $($Service.Label) 시작됨 (PID: $($live.Pid), 주소: $($Service.Url))." -ForegroundColor Green
            return
        }
        if ($proc.HasExited) {
            $errText = ''
            if (Test-Path -LiteralPath $Service.ErrLog) {
                $errText = (Get-Content -LiteralPath $Service.ErrLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue)
            }
            $detail = if ($errText) { $errText.Trim() } else { "종료 코드: $($proc.ExitCode)" }
            throw "$($Service.Label) 시작에 실패했습니다: $detail"
        }
    }

    throw "$($Service.Label)가 시작되었으나 $($Service.Port)번 포트 응답을 확인하지 못했습니다. 로그($($Service.ErrLog))를 확인하세요."
}

function Stop-Daemon {
    param(
        [Parameter(Mandatory = $true)]
        [pscustomobject]$Service
    )

    $existing = Get-DaemonProcess -Service $Service
    if ($null -eq $existing) {
        Write-Host "[안내] $($Service.Label)가 실행 중이 아닙니다 (포트: $($Service.Port))." -ForegroundColor DarkYellow
        return
    }
    if (-not $existing.Matched) {
        throw "$($Service.Port)번 포트를 다른 프로그램($($existing.ProcessName), PID: $($existing.Pid))이 사용 중이므로 종료하지 않았습니다."
    }

    if ($Service.Key -eq 'api' -and -not $Force) {
        $health = Get-ApiHealth
        if ($null -ne $health -and $null -ne $health.busy -and @($health.busy).Count -gt 0) {
            $busyModels = (@($health.busy) -join ', ')
            throw "modu-api가 현재 요청($busyModels)을 처리 중입니다. 완료 후 종료하거나 -Force 옵션을 사용하세요."
        }
    }

    Write-Host "[종료] $($Service.Label) 종료 중 (PID: $($existing.Pid))..." -ForegroundColor Cyan
    Stop-Process -Id $existing.Pid -Force -ErrorAction Stop

    for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 250
        $check = Get-DaemonProcess -Service $Service
        if ($null -eq $check) {
            Write-Host "[완료] $($Service.Label)가 정상 종료되었습니다." -ForegroundColor Green
            return
        }
    }

    throw "$($Service.Label)(PID: $($existing.Pid)) 종료 후에도 $($Service.Port)번 포트가 아직 해제되지 않았습니다."
}

function Show-Status {
    param(
        [string[]]$Keys
    )

    Write-Host '=== 모두의 AI 로컬 데몬 상태 ===' -ForegroundColor Cyan
    foreach ($key in $Keys) {
        $svc = $Services[$key]
        $proc = Get-DaemonProcess -Service $svc
        if ($null -eq $proc) {
            Write-Host " - $($svc.Label): 중지됨 (포트 $($svc.Port))" -ForegroundColor DarkYellow
        }
        elseif ($proc.Matched) {
            Write-Host " - $($svc.Label): 실행 중 (PID: $($proc.Pid), 주소: $($svc.Url))" -ForegroundColor Green
        }
        else {
            Write-Host " - $($svc.Label): 포트 $($svc.Port) 충돌 ($($proc.ProcessName), PID: $($proc.Pid))" -ForegroundColor Red
        }
    }

    if ($Keys -contains 'api') {
        $health = Get-ApiHealth
        if ($null -eq $health) {
            Write-Host ' - Chrome 확장 상태: 조회 불가 (서버 꺼짐 또는 .api-key 없음)' -ForegroundColor DarkYellow
        }
        else {
            $connText = if ($health.connected) { '연결됨' } else { '미연결' }
            $busyText = if ($null -ne $health.busy -and @($health.busy).Count -gt 0) { (@($health.busy) -join ', ') } else { '없음' }
            $color = if ($health.connected) { 'Green' } else { 'Yellow' }
            Write-Host " - Chrome 확장 상태: ${connText} (처리 중: ${busyText})" -ForegroundColor $color
        }
    }
}

Push-Location -LiteralPath $PSScriptRoot
try {
    switch ($Action) {
        'status' {
            Show-Status -Keys (Get-TargetKeys -SelectedTarget $Target -Order 'start')
        }
        'start' {
            foreach ($key in (Get-TargetKeys -SelectedTarget $Target -Order 'start')) {
                Start-Daemon -Service $Services[$key]
            }
            if ($OpenBrowser -and ($Target -eq 'all' -or $Target -eq 'web')) {
                Start-Process 'http://127.0.0.1:18766'
            }
        }
        'stop' {
            foreach ($key in (Get-TargetKeys -SelectedTarget $Target -Order 'stop')) {
                Stop-Daemon -Service $Services[$key]
            }
        }
        'restart' {
            foreach ($key in (Get-TargetKeys -SelectedTarget $Target -Order 'stop')) {
                Stop-Daemon -Service $Services[$key]
            }
            foreach ($key in (Get-TargetKeys -SelectedTarget $Target -Order 'start')) {
                Start-Daemon -Service $Services[$key]
            }
            if ($OpenBrowser -and ($Target -eq 'all' -or $Target -eq 'web')) {
                Start-Process 'http://127.0.0.1:18766'
            }
        }
    }
}
catch {
    Write-Host "[실패] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
finally {
    Pop-Location
}
