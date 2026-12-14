param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[0-9a-fA-F]{40}$')]
    [string]$Commit,
    [switch]$BuildFaostat,
    [string]$InstallPath = (Join-Path $env:USERPROFILE '.codex\mcp\econstats'),
    [string]$BunPath = (Join-Path $env:USERPROFILE '.bun\bin\bun.exe')
)
$ErrorActionPreference = 'Stop'
$Commit = $Commit.ToLowerInvariant()
$installDirectory = (Resolve-Path -LiteralPath $InstallPath).Path
if (-not (Test-Path -LiteralPath $BunPath -PathType Leaf)) { throw 'Bun executable not found.' }
function Invoke-InstallGit {
    param([string[]]$GitArgs)
    $result = & git -C $installDirectory @GitArgs
    if ($LASTEXITCODE -ne 0) { throw 'Git operation failed; installation was stopped.' }
    return $result
}
$origin = (Invoke-InstallGit -GitArgs @('remote','get-url','origin')).Trim()
if ($origin -notmatch '^https://github\.com/incanberra/econstats-mcp(?:\.git)?$') {
    throw 'Installation origin is not the expected HTTPS fork. No update attempted.'
}
$dirty = Invoke-InstallGit -GitArgs @('status','--porcelain','--untracked-files=no')
if ($dirty) { throw 'The installation has tracked local changes. Preserve or commit them before updating.' }
$envPath = Join-Path $installDirectory '.env'
$hadEnv = Test-Path -LiteralPath $envPath -PathType Leaf
$envHashBefore = if ($hadEnv) { (Get-FileHash -LiteralPath $envPath -Algorithm SHA256).Hash } else { $null }
$previous = (Invoke-InstallGit -GitArgs @('rev-parse','HEAD')).Trim()
$previousBranch = Invoke-InstallGit -GitArgs @('branch','--show-current')
Invoke-InstallGit -GitArgs @('fetch','origin','refs/heads/main:refs/remotes/origin/main') | Out-Null
& git -C $installDirectory merge-base --is-ancestor $Commit refs/remotes/origin/main
if ($LASTEXITCODE -ne 0) { throw 'The requested commit is not on the expected main branch.' }
$changed = $false
try {
    if ($previous -ne $Commit) {
        Write-Host "Keeping the previous revision $previous on its existing branch."
        Invoke-InstallGit -GitArgs @('switch','--detach',$Commit) | Out-Null
        $changed = $true
    }
    $installedCommit = (Invoke-InstallGit -GitArgs @('rev-parse','HEAD')).Trim()
    if ($installedCommit -ne $Commit) { throw 'Installed commit does not match the release.' }
    Push-Location -LiteralPath $installDirectory
    try {
        & $BunPath install --frozen-lockfile --ignore-scripts
        if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
        & $BunPath --no-env-file run typecheck
        if ($LASTEXITCODE -ne 0) { throw 'Type checking failed.' }
        & $BunPath --no-env-file test
        if ($LASTEXITCODE -ne 0) { throw 'Regression tests failed.' }
    } finally { Pop-Location }
} catch {
    if ($changed) {
        Write-Warning "Validation failed. Restoring $previous."
        if ($previousBranch) {
            Invoke-InstallGit -GitArgs @('switch',$previousBranch) | Out-Null
        } else {
            Invoke-InstallGit -GitArgs @('switch','--detach',$previous) | Out-Null
        }
        Push-Location -LiteralPath $installDirectory
        try {
            & $BunPath install --frozen-lockfile --ignore-scripts
            if ($LASTEXITCODE -ne 0) { throw 'Prior checkout restored but dependency restore failed.' }
        } finally { Pop-Location }
    }
    throw
} finally {
    $hasEnvAfter = Test-Path -LiteralPath $envPath -PathType Leaf
    if ($hasEnvAfter -ne $hadEnv) { throw 'Credential-file presence changed; inspect the installation before continuing.' }
    if ($hadEnv -and (Get-FileHash -LiteralPath $envPath -Algorithm SHA256).Hash -ne $envHashBefore) {
        throw 'Credential file changed; inspect the installation before continuing. No credential values were displayed.'
    }
}
Write-Host "Updated EconStats to $installedCommit. Restart or reconnect Codex to load the updated tools."
if ($BuildFaostat) {
    Push-Location -LiteralPath $installDirectory
    try {
        & $BunPath --no-env-file run build:faostat
        if ($LASTEXITCODE -ne 0) { throw 'Server installed. FAOSTAT snapshot build failed. Retry with bun run build:faostat.' }
    } finally { Pop-Location }
}
