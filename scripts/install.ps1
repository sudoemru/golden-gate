# Golden Gate installer for Windows (PowerShell 5.1 and 7).
# NOT RUN ON REAL WINDOWS yet: it mirrors scripts/install.sh (which is tested), and
# the Windows CI leg runs the contract tests in src/installers.test.ts.
#
#   .\install.ps1                                  # npm, tag "beta" (once published)
#   .\install.ps1 -Source .\sudoemru-open-gate-0.9.0-beta.3.tgz
#   .\install.ps1 -Source https://github.com/<owner>/<repo>/releases/download/v0.9.0-beta.3/sudoemru-open-gate-0.9.0-beta.3.tgz
#   .\install.ps1 -Uninstall
#   & ([scriptblock]::Create((irm <URL>/install.ps1))) -Source .\sudoemru-open-gate.tgz
#
# Checks Node, verifies the tarball's sha256 when a checksum is available
# (-Sha256 <hex>, -Checksums <file|https-url>, or a SHA256SUMS next to the
# tarball), installs with `npm install -g --prefix` into a folder you own, and
# prints the next steps. It never edits an agent's config, your PATH, or
# ~/.opengate, and never runs `opengate init` for you.
#
# Under `irm | iex` this text runs in the caller's own session: `exit` would
# close their window, and script-level variables would outlive the install.
# So the body runs in a child scope and every stop is a thrown error.
[CmdletBinding()]
param(
    [string]$Source = $env:OPENGATE_INSTALL_SOURCE,
    [string]$Tag = $(if ($env:OPENGATE_INSTALL_TAG) { $env:OPENGATE_INSTALL_TAG } else { "beta" }),
    [string]$Sha256 = $env:OPENGATE_INSTALL_SHA256,
    [string]$Checksums = $env:OPENGATE_INSTALL_CHECKSUMS,
    [string]$Prefix = $env:OPENGATE_INSTALL_PREFIX,
    [switch]$Uninstall,
    [switch]$Yes
)

& {
    $ErrorActionPreference = "Stop"
    $package = "@sudoemru/open-gate"
    $tempDir = $null

    function Stop-Install {
        param([string]$Message)
        throw "Golden Gate installation stopped: $Message"
    }

    # Registry entries are added, never substituted: under `irm | iex` this is the
    # caller's own session, and a version manager (fnm) lives only in its PATH.
    function Update-SessionPath {
        $separator = [IO.Path]::PathSeparator
        $entries = @()
        foreach ($part in @($env:Path, [Environment]::GetEnvironmentVariable("Path", "Machine"), [Environment]::GetEnvironmentVariable("Path", "User"))) {
            if (-not $part) { continue }
            foreach ($entry in $part.Split($separator)) {
                if ($entry -and $entries -notcontains $entry) { $entries += $entry }
            }
        }
        $env:Path = $entries -join $separator
    }

    function Test-Command {
        param([string]$Name)
        return $null -ne (Get-Command $Name -ErrorAction SilentlyContinue)
    }

    function Get-NodeVersion {
        if (-not (Test-Command "node.exe")) { return $null }
        try {
            $text = (& node.exe -v | Out-String).Trim().TrimStart("v")
            if ($LASTEXITCODE -ne 0) { return $null }
            return [version]$text
        } catch {
            return $null
        }
    }

    # npm and every npm -g package ship a .ps1 shim next to the .cmd one, and
    # PowerShell prefers the .ps1, which the default execution policy blocks.
    # Calling the .cmd shims keeps the install independent of that policy.
    function Invoke-Native {
        param(
            [string]$Command,
            [string[]]$Arguments,
            [string]$Description
        )
        & $Command @Arguments
        if ($LASTEXITCODE -ne 0) {
            Stop-Install "$Description failed with exit code $LASTEXITCODE."
        }
    }

    function Get-InstalledVersion {
        param([string]$Dir)
        $cmd = Join-Path $Dir "opengate.cmd"
        if (-not (Test-Path -LiteralPath $cmd)) { return $null }
        try { return ((& $cmd --version | Out-String).Trim()) } catch { return $null }
    }

    function Get-Download {
        param([string]$Url, [string]$Dest)
        if ($Url -notmatch '^https://') { Stop-Install "only https:// URLs are accepted (got $Url)." }
        # Windows PowerShell 5.1 on older .NET offers TLS 1.0/1.1 only (GitHub refuses it), and its progress bar makes
        # Invoke-WebRequest crawl. Both are session-local; the caller's settings are restored.
        $savedProtocol = [Net.ServicePointManager]::SecurityProtocol
        $savedProgress = $ProgressPreference
        try {
            [Net.ServicePointManager]::SecurityProtocol = $savedProtocol -bor [Net.SecurityProtocolType]::Tls12
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Dest
        } finally {
            [Net.ServicePointManager]::SecurityProtocol = $savedProtocol
            $ProgressPreference = $savedProgress
        }
    }

    function Find-Sum {
        param([string]$SumsFile, [string]$Name)
        foreach ($line in Get-Content -LiteralPath $SumsFile) {
            if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$' -and $Matches[2] -eq $Name) {
                return $Matches[1].ToLowerInvariant()
            }
        }
        return $null
    }

    function Show-PolicyHint {
        $policy = Get-ExecutionPolicy
        if ($policy -eq "Restricted" -or $policy -eq "AllSigned" -or $policy -eq "Undefined") {
            Write-Host ""
            Write-Host "PowerShell's execution policy ($policy) blocks the opengate command in this shell." -ForegroundColor Yellow
            Write-Host "Use opengate.cmd, or allow local scripts for your user with:" -ForegroundColor Yellow
            Write-Host "  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned" -ForegroundColor Yellow
        }
    }

    try {
        Update-SessionPath

        $minimum = [version]"22.13.0"
        $node = Get-NodeVersion
        if ($null -eq $node -or $node -lt $minimum) {
            $found = if ($null -eq $node) { "was not found" } else { "$node is installed" }
            Write-Host "Node.js 22.13 or newer is required." -ForegroundColor Yellow
            Write-Host "Get it with: winget install --exact --id OpenJS.NodeJS.LTS   (or https://nodejs.org/en/download, or your Node version manager), then run this installer again." -ForegroundColor Yellow
            Stop-Install "Node.js 22.13 or newer $found."
        }
        if (-not (Test-Command "npm.cmd")) {
            Stop-Install "npm is not available even though Node.js is installed. Repair Node.js, then run this installer again."
        }

        # Prefix: the one given, else the user's npm prefix (a user folder on Windows).
        if (-not $Prefix) {
            $Prefix = (& npm.cmd prefix -g | Out-String).Trim()
            if (-not $Prefix) { $Prefix = Join-Path $env:APPDATA "npm" }
        }
        $old = Get-InstalledVersion $Prefix

        if ($Uninstall) {
            if (-not $old -and -not (Test-Path -LiteralPath (Join-Path $Prefix "node_modules\$package"))) {
                Write-Host "Golden Gate is not installed under $Prefix. Nothing to do."
                return
            }
            Invoke-Native "npm.cmd" @("uninstall", "-g", "--prefix", $Prefix, $package) "Uninstalling Golden Gate"
            Write-Host "Golden Gate removed from $Prefix."
            Write-Host "Left in place: ~/.opengate (your ledger and policy) and any hook entries already written into agent configs."
            return
        }

        $src = $Source
        if (-not $src) { $src = "$package@$Tag" }
        $spec = $src
        $expected = $Sha256
        $sums = $null
        $file = $null
        $name = $null

        if ($src -match '^https://') {
            $tempDir = Join-Path ([IO.Path]::GetTempPath()) ("opengate-install-" + [guid]::NewGuid().ToString("N"))
            [void](New-Item -ItemType Directory -Path $tempDir)
            $name = ($src.Split("?")[0]).Split("/")[-1]
            $file = Join-Path $tempDir $name
            Write-Host "Downloading $src"
            Get-Download $src $file
            if (-not $expected -and -not $Checksums) {
                try {
                    $sums = Join-Path $tempDir "SHA256SUMS"
                    Get-Download ($src.Substring(0, $src.LastIndexOf("/")) + "/SHA256SUMS") $sums
                } catch { $sums = $null }
            }
        } elseif (Test-Path -LiteralPath $src -PathType Leaf) {
            $file = (Resolve-Path -LiteralPath $src).Path
            $name = Split-Path -Leaf $file
            $sibling = Join-Path (Split-Path -Parent $file) "SHA256SUMS"
            if (-not $expected -and -not $Checksums -and (Test-Path -LiteralPath $sibling)) { $sums = $sibling }
        } else {
            if ($src -match '\.(tgz|tar\.gz)$' -or $src -match '^[.\\/]') { Stop-Install "file not found: $src" }
            if ($expected -or $Checksums) { Stop-Install "-Sha256/-Checksums apply to a tarball (-Source <file.tgz|https-url>), not to the npm spec $src." }
            Write-Host "Source: npm registry ($src; npm verifies the registry integrity hash)."
        }

        if ($file) {
            if ($Checksums) {
                if ($Checksums -match '^https://') {
                    if (-not $tempDir) { $tempDir = Join-Path ([IO.Path]::GetTempPath()) ("opengate-install-" + [guid]::NewGuid().ToString("N")); [void](New-Item -ItemType Directory -Path $tempDir) }
                    $sums = Join-Path $tempDir "SHA256SUMS.arg"
                    Get-Download $Checksums $sums
                } elseif (Test-Path -LiteralPath $Checksums) {
                    $sums = $Checksums
                } else {
                    Stop-Install "checksum file not found: $Checksums"
                }
                $expected = Find-Sum $sums $name
                if (-not $expected) { Stop-Install "$name has no line in $Checksums." }
            } elseif (-not $expected -and $sums) {
                $expected = Find-Sum $sums $name
                if (-not $expected) { Write-Warning "$sums has no entry for $name; integrity not verified." }
            }
            if ($expected) {
                $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
                if ($actual -ne $expected.ToLowerInvariant()) {
                    Stop-Install "sha256 mismatch for ${name}: expected $expected, got $actual. Nothing was installed."
                }
                Write-Host "sha256 verified: $actual"
            } else {
                Write-Warning "no checksum available for $name; integrity not verified (pass -Sha256 or -Checksums)."
            }
            $spec = $file
        }

        Write-Host "Installing Golden Gate into $Prefix"
        [void](New-Item -ItemType Directory -Force -Path $Prefix)
        # Up to 0.9.0-beta.30 the package was called open-gate; both names own the opengate bin link.
        if (Test-Path -LiteralPath (Join-Path $Prefix "node_modules\open-gate")) {
            Invoke-Native "npm.cmd" @("uninstall", "-g", "--prefix", $Prefix, "open-gate") "Removing the old open-gate package"
        }
        Invoke-Native "npm.cmd" @("install", "-g", "--prefix", $Prefix, "--no-fund", "--no-audit", $spec) "Installing Golden Gate from $spec"

        $new = Get-InstalledVersion $Prefix
        if (-not $new) { Stop-Install "opengate.cmd was not found in $Prefix after installation." }
        if (-not $old) { Write-Host "Installed Golden Gate $new." }
        elseif ($old -eq $new) { Write-Host "Golden Gate $new was already installed; reinstalled in place." }
        else { Write-Host "Upgraded Golden Gate $old -> $new." }

        $onPath = ($env:Path.Split([IO.Path]::PathSeparator) | Where-Object { $_.TrimEnd("\") -eq $Prefix.TrimEnd("\") }).Count -gt 0
        if (-not $onPath) {
            Write-Host ""
            Write-Host "$Prefix is not on your PATH. Add it (the installer does not edit your PATH):"
            Write-Host "  [Environment]::SetEnvironmentVariable('Path', `"$Prefix;`" + [Environment]::GetEnvironmentVariable('Path','User'), 'User')"
        }
        Show-PolicyHint
        Write-Host ""
        Write-Host "Next steps (the installer changed nothing outside $Prefix):"
        Write-Host "  opengate init      # connect your agents; shows what it will change"
        Write-Host "  opengate doctor    # proves the hooks actually run"
    } finally {
        if ($tempDir -and (Test-Path -LiteralPath $tempDir)) {
            Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
