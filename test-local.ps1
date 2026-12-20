$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$logDir = Join-Path $PSScriptRoot "runs"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$log = Join-Path $logDir "diagnostics_$stamp.log"
$results = @()

Start-Transcript -Path $log

function Test-Step {
    param(
        [string]$Name,
        [scriptblock]$Command
    )

    Write-Host "`n===== $Name =====" -ForegroundColor Cyan

    try {
        $global:LASTEXITCODE = 0
        & $Command

        if ($LASTEXITCODE -ne 0) {
            throw "Exit code: $LASTEXITCODE"
        }

        $script:results += [PSCustomObject]@{
            Task = $Name
            Status = "PASS"
        }

        Write-Host "PASS: $Name" -ForegroundColor Green
    }
    catch {
        $script:results += [PSCustomObject]@{
            Task = $Name
            Status = "FAIL"
        }

        Write-Host "FAIL: $Name" -ForegroundColor Red
        Write-Host $_.Exception.Message
    }
}

try {
    Test-Step "Node.js version" {
        node --version
    }

    Test-Step "npm version" {
        npm --version
    }

    Test-Step "Git version" {
        git --version
    }

    Test-Step "Repository status" {
        git status --short
        git log -5 --oneline
    }

    Write-Host "`n===== REPOSITORY FILES ====="
    Get-ChildItem -Force | Select-Object Name

    if (!(Test-Path "package.json")) {
        throw "package.json missing. Repository may be empty."
    }

    $pkg = Get-Content package.json -Raw | ConvertFrom-Json

    Write-Host "`n===== PACKAGE.JSON ====="
    Get-Content package.json

    Test-Step "Install dependencies" {
        if (Test-Path "package-lock.json") {
            npm ci
        }
        else {
            npm install
        }
    }

    Test-Step "Verify Omega packages" {
        npm ls @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory --depth=0
    }

    Test-Step "Forbidden dependency scope" {
        $deps = @()

        foreach ($section in @("dependencies", "devDependencies", "optionalDependencies")) {
            if ($pkg.$section) {
                $deps += $pkg.$section.PSObject.Properties.Name
            }
        }

        $invalid = $deps | Where-Object { $_ -like "@omega/*" }

        if ($invalid) {
            throw "Forbidden dependencies: $invalid"
        }
    }

    Test-Step "Environment configuration" {
        if (!(Test-Path ".env")) {
            if (Test-Path ".env.example") {
                Copy-Item ".env.example" ".env"
                throw ".env created. Credentials must be configured."
            }

            throw ".env and .env.example missing."
        }

        Write-Host ".env exists. Secrets hidden."
    }

    Test-Step "Environment Git protection" {
        git check-ignore .env

        if ($LASTEXITCODE -ne 0) {
            throw ".env is not ignored by Git."
        }
    }

    Write-Host "`n===== AVAILABLE NPM SCRIPTS ====="
    npm run

    $scripts = @()

    if ($pkg.scripts) {
        $scripts = @($pkg.scripts.PSObject.Properties.Name)
    }

    $checks = @(
        "lint",
        "typecheck",
        "type-check",
        "build",
        "test",
        "test:unit",
        "test:integration",
        "test:e2e",
        "test:recovery",
        "test:crash",
        "test:replay",
        "test:coverage"
    )

    foreach ($name in $checks) {
        if ($scripts -contains $name) {
            Test-Step "npm run $name" {
                npm run $name
            }
        }
        else {
            Write-Host "SKIP: $name not configured" -ForegroundColor Yellow
        }
    }

    Write-Host "`n===== SONARQUBE CONFIGURATION ====="

    if (Test-Path "sonar-project.properties") {
        Write-Host "SonarQube configuration found."
    }
    else {
        Write-Host "SonarQube properties file not found." -ForegroundColor Yellow
    }

    if (Test-Path ".github/workflows") {
        Get-ChildItem ".github/workflows" | Select-Object Name
    }

    Write-Host "`n===== LIVE EXECUTION COMMANDS ====="

    $scripts | Where-Object {
        $_ -match "agent|demo|night|run|start|sonar|replay|recover"
    } | ForEach-Object {
        Write-Host "npm run $_"
    }

} catch {
    $results += [PSCustomObject]@{
        Task = "Fatal setup error"
        Status = "FAIL"
    }

    Write-Host $_.Exception.Message -ForegroundColor Red

} finally {
    Write-Host "`n===== FINAL TEST REPORT =====" -ForegroundColor Cyan

    $results | Format-Table -AutoSize

    ConvertTo-Json -InputObject @($results) |
        Set-Content (Join-Path $logDir "summary_$stamp.json")

    $passed = @($results | Where-Object Status -eq "PASS").Count
    $failed = @($results | Where-Object Status -eq "FAIL").Count

    Write-Host "Passed: $passed" -ForegroundColor Green
    Write-Host "Failed: $failed" -ForegroundColor Red

    Write-Host "`nLog saved to: $log"

    Stop-Transcript
}

if ($failed -gt 0) {
    exit 1
}

exit 0
