param(
    [switch]$DryRun,
    [switch]$NoPush,
    [switch]$SkipTests,
    [switch]$AdoptRewrittenUpstream
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,
        [string[]]$Arguments = @(),
        [string]$FailureMessage = '명령 실행에 실패했습니다.'
    )

    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $FilePath @Arguments
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevPref
    }

    if ($code -ne 0) {
        throw "$FailureMessage (종료 코드: $code)"
    }
}

function Invoke-GitCapture {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$Arguments
    )

    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & git @Arguments 2>$null
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevPref
    }

    return [pscustomobject]@{
        ExitCode = $code
        Output   = $output
    }
}

function Confirm-PushOrigin {
    param(
        [int]$AheadCount
    )

    if ($DryRun -or $NoPush) {
        return
    }
    if ($AheadCount -le 0) {
        Write-Host '[안내] origin/main과 이미 동기화되어 있어 푸시할 커밋이 없습니다.' -ForegroundColor Cyan
        return
    }

    Write-Host ''
    Write-Host "[확인] origin/main보다 ${AheadCount}개 커밋이 앞서 있습니다." -ForegroundColor Yellow
    $answer = Read-Host 'origin/main에 푸시하시겠습니까? (Y/N)'
    if ($answer -match '^(y|yes)$') {
        Write-Host '[실행] git push origin main' -ForegroundColor Cyan
        Invoke-Native -FilePath 'git' -Arguments @('push', 'origin', 'main') -FailureMessage 'origin/main 푸시에 실패했습니다.'
        Write-Host '[완료] origin/main 푸시를 완료했습니다.' -ForegroundColor Green
    }
    else {
        Write-Host '[건너뜀] origin/main 푸시를 건너뛰었습니다. 필요 시 나중에 git push origin main을 실행하세요.' -ForegroundColor DarkYellow
    }
}

function Test-LocalServerIdle {
    $apiKeyPath = Join-Path $PSScriptRoot '.api-key'
    if (-not (Test-Path -LiteralPath $apiKeyPath)) {
        return
    }

    $apiKey = (Get-Content -LiteralPath $apiKeyPath -Raw -Encoding UTF8).Trim()
    if (-not $apiKey) {
        return
    }

    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:18765/health' -Headers @{ Authorization = "Bearer $apiKey" } -TimeoutSec 2
    }
    catch {
        # 서버가 꺼져 있거나 접근 불가하면 동기화를 계속 진행
        return
    }

    if ($null -ne $health.busy -and @($health.busy).Count -gt 0) {
        $busyModels = (@($health.busy) -join ', ')
        throw "로컬 서버가 현재 요청($busyModels)을 처리 중입니다. 요청 완료 후 다시 실행하세요."
    }
}

Push-Location -LiteralPath $PSScriptRoot
try {
    Write-Host '=== 모두의 AI 로컬 API (upstream/main) 동기화 ===' -ForegroundColor Cyan

    # 1. 사전 점검
    $upstreamCheck = Invoke-GitCapture -Arguments @('remote', 'get-url', 'upstream')
    if ($upstreamCheck.ExitCode -ne 0) {
        throw 'upstream 원격 저장소가 등록되어 있지 않습니다.'
    }
    $originCheck = Invoke-GitCapture -Arguments @('remote', 'get-url', 'origin')
    if ($originCheck.ExitCode -ne 0) {
        throw 'origin 원격 저장소가 등록되어 있지 않습니다.'
    }

    $branchResult = Invoke-GitCapture -Arguments @('branch', '--show-current')
    $currentBranch = ($branchResult.Output | Out-String).Trim()
    if ($branchResult.ExitCode -ne 0 -or $currentBranch -ne 'main') {
        throw "현재 브랜치가 main이 아닙니다 (현재: '$currentBranch'). main 브랜치로 전환한 뒤 다시 실행하세요."
    }

    $diffUnstaged = Invoke-GitCapture -Arguments @('diff', '--quiet')
    $diffStaged = Invoke-GitCapture -Arguments @('diff', '--cached', '--quiet')
    if ($diffUnstaged.ExitCode -ne 0 -or $diffStaged.ExitCode -ne 0) {
        throw '커밋되지 않은 변경 사항이 있습니다. 변경 내용을 커밋하거나 정리한 뒤 다시 실행하세요.'
    }

    Test-LocalServerIdle

    # 2. upstream 가져오기
    Write-Host '[1/4] upstream 원격 저장소에서 최신 이력을 가져오는 중...' -ForegroundColor Cyan
    Invoke-Native -FilePath 'git' -Arguments @('fetch', 'upstream') -FailureMessage 'git fetch upstream 실행에 실패했습니다.'

    $incomingResult = Invoke-GitCapture -Arguments @('rev-list', '--count', 'HEAD..upstream/main')
    if ($incomingResult.ExitCode -ne 0) {
        throw 'upstream/main 커밋 수를 확인하지 못했습니다.'
    }
    $incomingCount = [int](($incomingResult.Output | Out-String).Trim())

    $aheadResult = Invoke-GitCapture -Arguments @('rev-list', '--count', 'origin/main..HEAD')
    $aheadCount = 0
    if ($aheadResult.ExitCode -eq 0) {
        $aheadCount = [int](($aheadResult.Output | Out-String).Trim())
    }

    if ($incomingCount -eq 0) {
        Write-Host '[완료] 이미 upstream/main과 동일한 최신 상태입니다.' -ForegroundColor Green
        Confirm-PushOrigin -AheadCount $aheadCount
        exit 0
    }

    Write-Host "[2/4] 가져올 새 커밋 (${incomingCount}개):" -ForegroundColor Cyan
    Invoke-Native -FilePath 'git' -Arguments @('log', '--oneline', 'HEAD..upstream/main') -FailureMessage '커밋 목록 조회에 실패했습니다.'

    $mergeBaseResult = Invoke-GitCapture -Arguments @('merge-base', 'HEAD', 'upstream/main')
    $hasCommonAncestor = ($mergeBaseResult.ExitCode -eq 0)
    if (-not $hasCommonAncestor) {
        Write-Host ''
        Write-Host '[경고] upstream/main의 커밋 히스토리가 재작성(force push)되어 공통 조상이 없습니다.' -ForegroundColor Yellow
    }

    if ($DryRun) {
        Write-Host ''
        Write-Host '[DryRun] 변경될 파일 요약:' -ForegroundColor Yellow
        Invoke-Native -FilePath 'git' -Arguments @('diff', '--stat', 'HEAD..upstream/main') -FailureMessage '변경 파일 요약 조회에 실패했습니다.'
        Write-Host '[DryRun] 실제 병합·테스트·푸시는 실행하지 않았습니다.' -ForegroundColor Yellow
        exit 0
    }

    if (-not $hasCommonAncestor -and -not $AdoptRewrittenUpstream) {
        Write-Host ''
        Write-Host '[중단] 공통 조상이 없어 일반 git merge를 실행하면 거부(unrelated histories)됩니다.' -ForegroundColor Red
        Write-Host '원본 저장소의 최신 변경을 반영하되 로컬 전용 파일(requirements.txt 등)은 유지하려면 아래 명령을 실행하세요:' -ForegroundColor Yellow
        Write-Host '  .\sync-upstream.ps1 -AdoptRewrittenUpstream' -ForegroundColor Cyan
        Write-Host '  (참고: 원본 파일을 직접 수정한 이력이 있다면 먼저 백업하거나 변경 내용을 확인하세요.)' -ForegroundColor DarkYellow
        exit 1
    }

    # 3. upstream/main 병합
    $beforeHeadResult = Invoke-GitCapture -Arguments @('rev-parse', 'HEAD')
    $beforeHead = ($beforeHeadResult.Output | Out-String).Trim()

    if ($hasCommonAncestor) {
        Write-Host '[3/4] upstream/main 병합 중...' -ForegroundColor Cyan
        $mergeArgs = @('merge', 'upstream/main', '--no-edit')
    }
    else {
        Write-Host '[3/4] 재작성된 upstream/main 병합 중 (--allow-unrelated-histories -X theirs)...' -ForegroundColor Cyan
        $mergeArgs = @('merge', '--allow-unrelated-histories', '-X', 'theirs', 'upstream/main', '--no-edit')
    }
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & git @mergeArgs
        $mergeCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevPref
    }

    if ($mergeCode -ne 0) {
        Write-Host ''
        Write-Host '[오류] 병합 중 충돌이 발생했습니다. 푸시를 중단합니다.' -ForegroundColor Red
        Write-Host '충돌을 직접 해결한 뒤 git commit 하거나, 취소하려면 git merge --abort 를 실행하세요.' -ForegroundColor Yellow
        exit 1
    }

    # 4. 변경 파일 기반 후속 처리 및 테스트
    $changedResult = Invoke-GitCapture -Arguments @('diff', '--name-only', "$beforeHead..HEAD")
    $changedFiles = @()
    if ($changedResult.ExitCode -eq 0 -and $null -ne $changedResult.Output) {
        $changedFiles = @($changedResult.Output | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }

    if ($changedFiles -contains 'package.json' -or $changedFiles -contains 'package-lock.json') {
        Write-Host '[후속] package.json/package-lock.json 변경 감지 → npm 의존성 재설치 중...' -ForegroundColor Cyan
        Invoke-Native -FilePath 'npm.cmd' -Arguments @('ci', '--ignore-scripts') -FailureMessage 'npm ci 실행에 실패했습니다.'
    }

    if ($SkipTests) {
        Write-Host '[4/4] -SkipTests 옵션으로 자동 테스트를 건너뛰었습니다.' -ForegroundColor Yellow
    }
    else {
        Write-Host '[4/4] 자동 테스트(npm.cmd test) 실행 중...' -ForegroundColor Cyan
        $venvPython = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
        $prevModuTestPython = $env:MODU_TEST_PYTHON
        if (Test-Path -LiteralPath $venvPython) {
            $env:MODU_TEST_PYTHON = $venvPython
        }
        try {
            Invoke-Native -FilePath 'npm.cmd' -Arguments @('test') -FailureMessage '자동 테스트가 실패했습니다. origin/main 푸시를 중단합니다.'
        }
        finally {
            if ($null -eq $prevModuTestPython) {
                Remove-Item Env:MODU_TEST_PYTHON -ErrorAction SilentlyContinue
            }
            else {
                $env:MODU_TEST_PYTHON = $prevModuTestPython
            }
        }
    }

    if ($changedFiles -contains 'modu.mjs' -or $changedFiles -contains 'images.mjs') {
        Write-Host '[주의] modu.mjs 또는 images.mjs가 업데이트되었습니다. 실행 중인 node .\modu.mjs serve 를 재시작하세요.' -ForegroundColor Yellow
    }
    if ($changedFiles | Where-Object { $_ -like 'extension/*' }) {
        Write-Host '[주의] extension/ 폴더가 업데이트되었습니다. chrome://extensions 에서 "모두의 AI 로컬 연결" 새로고침을 눌러 주세요.' -ForegroundColor Yellow
    }

    # 5. 푸시 확인
    $afterAheadResult = Invoke-GitCapture -Arguments @('rev-list', '--count', 'origin/main..HEAD')
    $afterAheadCount = 0
    if ($afterAheadResult.ExitCode -eq 0) {
        $afterAheadCount = [int](($afterAheadResult.Output | Out-String).Trim())
    }
    Confirm-PushOrigin -AheadCount $afterAheadCount
}
catch {
    Write-Host "[실패] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
finally {
    Pop-Location
}
