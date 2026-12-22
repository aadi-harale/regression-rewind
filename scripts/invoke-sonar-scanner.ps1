param(
  [Parameter(Mandatory = $true)][string]$ScannerPath,
  [Parameter(Mandatory = $true)][string]$ArgumentsFile
)

$ErrorActionPreference = 'Stop'
$scannerArguments = @(Get-Content -LiteralPath $ArgumentsFile -Raw | ConvertFrom-Json)
& $ScannerPath @scannerArguments
if ($null -eq $LASTEXITCODE) {
  exit 0
}
exit [int]$LASTEXITCODE
