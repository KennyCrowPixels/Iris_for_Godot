[CmdletBinding()]
param(
    [switch]$SkipDownload,
    [string]$ModelPath = "",
    [int]$MaxContext = 32768,
    [int]$Port = 8080,
    [ValidateSet("int8", "nvfp4", "fp16")]
    [string]$KvMode = "int8",
    [ValidateSet("desktop", "headless")]
    [string]$VramProfile = "desktop",
    [int]$VramReserveMib = 1400
)

# Step 4.0b: when -VramProfile is explicitly headless and no explicit reserve was
# given, squeeze the reserve to 700 MiB for unattended boxes.
if ($PSBoundParameters.ContainsKey('VramProfile') -and $VramProfile -eq 'headless' -and -not $PSBoundParameters.ContainsKey('VramReserveMib')) {
    $VramReserveMib = 700
}

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Write-Step([string]$Msg) {
    Write-Host ""
    Write-Host "=== $Msg ===" -ForegroundColor Cyan
}
function Write-Ok([string]$Msg) {
    Write-Host "[OK] $Msg" -ForegroundColor Green
}

Write-Step "1/7 Checking NVIDIA GPU & Driver"
try {
    $gpuInfo = & nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader
    if (-not $gpuInfo) { throw "nvidia-smi returned no output." }
    Write-Ok "GPU: $gpuInfo"
} catch {
    throw "nvidia-smi check failed. Install a current NVIDIA driver (R580+ recommended for CUDA 13): $_"
}

Write-Step "2/7 Checking uv"
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uvCmd) {
    if ($SkipDownload) {
        throw "uv is not installed and -SkipDownload was set."
    }
    Write-Host "Installing uv..." -ForegroundColor Yellow
    Invoke-RestMethod -Uri "https://astral.sh/uv/install.ps1" | Invoke-Expression
    $env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
    $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
}
if (-not $uvCmd) { throw "uv still not found on PATH after install." }
Write-Ok "uv: $($uvCmd.Source)"

$appDataDir = Join-Path $env:APPDATA "com.pixelcrowgames.iris-app"
$basaltDir = Join-Path $appDataDir "runtimes\basalt-ada"
$basaltBin = Join-Path $basaltDir "bin\basalt.exe"
$modelsDir = Join-Path $appDataDir "models"
$modelRepo = "florian862-art/Qwen4-35B-A3B-STQ-Basalt"
$modelName = "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt"
$modelDirectUrl = "https://huggingface.co/$modelRepo/resolve/main/$modelName"

New-Item -ItemType Directory -Force -Path $basaltDir | Out-Null
New-Item -ItemType Directory -Force -Path $modelsDir | Out-Null

Write-Step "3/7 Installing Basalt-Ada (Windows x64)"
if (-not (Test-Path $basaltBin)) {
    if ($SkipDownload) {
        throw "Missing $basaltBin and -SkipDownload was set."
    }
    $headers = @{ "User-Agent" = "Iris-Setup-Script" }
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/KurrynDev13/Basalt-Ada/releases/latest" -Headers $headers
    $asset = $release.assets | Where-Object { $_.name -match '^basalt-.*-windows-x64\.zip$' } | Select-Object -First 1
    if (-not $asset) {
        throw "Could not find a basalt-*-windows-x64.zip asset in release $($release.tag_name)."
    }
    Write-Host "Downloading $($asset.name) ($($release.tag_name))..." -ForegroundColor Yellow
    $zipPath = Join-Path $env:TEMP $asset.name
    $extractDir = Join-Path $env:TEMP ("basalt-extract-" + [guid]::NewGuid().ToString("N"))
    & curl.exe -fSL -o $zipPath $asset.browser_download_url
    if ($LASTEXITCODE -ne 0) { throw "Failed to download $($asset.browser_download_url)" }
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $foundExe = Get-ChildItem -Path $extractDir -Filter "basalt.exe" -Recurse | Select-Object -First 1
    if (-not $foundExe) { throw "Extracted archive did not contain basalt.exe." }
    $sourceRoot = Split-Path -Parent (Split-Path -Parent $foundExe.FullName)
    Copy-Item -Path (Join-Path $sourceRoot "*") -Destination $basaltDir -Recurse -Force
    Remove-Item -Path $zipPath -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $extractDir -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Ok "Basalt-Ada binary ready: $basaltBin"

Write-Step "4/7 Checking CUDA 13 cuBLAS DLLs"
$binDir = Join-Path $basaltDir "bin"
$cublas64 = Join-Path $binDir "cublas64_13.dll"
$cublasLt64 = Join-Path $binDir "cublasLt64_13.dll"
if (-not ((Test-Path $cublas64) -and (Test-Path $cublasLt64))) {
    if ($SkipDownload) {
        Write-Warning "cuBLAS 13 DLLs missing and -SkipDownload set; doctor/serve may fail unless they are on PATH."
    } else {
        $confirm = Read-Host "Download NVIDIA CUDA 13 libcublas redist zip and extract cublas64_13.dll + cublasLt64_13.dll into bin\? (y/N)"
        if ($confirm -match '^[Yy]') {
            $zipUrl = $null
            try {
                $manifest = Invoke-RestMethod -Uri "https://developer.download.nvidia.com/compute/cuda/redist/redistrib_13.0.2.json"
                $relPath = $manifest.libcublas.'windows-x86_64'.relative_path
                if ($relPath) {
                    $zipUrl = "https://developer.download.nvidia.com/compute/cuda/redist/$relPath"
                }
            } catch {
                Write-Warning "Manifest lookup failed; falling back to directory listing."
            }
            if (-not $zipUrl) {
                $listingUrl = "https://developer.download.nvidia.com/compute/cuda/redist/libcublas/windows-x86_64/"
                $html = (Invoke-WebRequest -Uri $listingUrl -UseBasicParsing).Content
                $matches = [regex]::Matches($html, 'libcublas-windows-x86_64-[0-9.]+-archive\.zip') |
                    ForEach-Object { $_.Value } | Sort-Object -Unique | Sort-Object {
                        [version](($_ -replace '^libcublas-windows-x86_64-', '') -replace '-archive\.zip$', '')
                    }
                $latestZip = $matches | Select-Object -Last 1
                if (-not $latestZip) { throw "Could not find a CUDA 13 libcublas windows-x86_64 zip." }
                $zipUrl = "$listingUrl$latestZip"
            }
            Write-Host "Fetching $zipUrl ..." -ForegroundColor Yellow
            $cublasZip = Join-Path $env:TEMP "libcublas-cuda13.zip"
            & curl.exe -fSL -o $cublasZip $zipUrl
            if ($LASTEXITCODE -ne 0) { throw "Failed to download $zipUrl" }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $archive = [System.IO.Compression.ZipFile]::OpenRead($cublasZip)
            try {
                foreach ($dll in @("cublas64_13.dll", "cublasLt64_13.dll")) {
                    $entry = $archive.Entries | Where-Object { $_.FullName -match "(^|[/\\])x64[/\\]$dll$" } | Select-Object -First 1
                    if (-not $entry) {
                        $entry = $archive.Entries | Where-Object { $_.Name -eq $dll } | Select-Object -First 1
                    }
                    if (-not $entry) { throw "$dll not found inside $cublasZip" }
                    $dest = Join-Path $binDir $dll
                    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
                    Write-Ok "Extracted $dll"
                }
            } finally {
                $archive.Dispose()
                Remove-Item -Path $cublasZip -Force -ErrorAction SilentlyContinue
            }
        } else {
            Write-Warning "Skipped cuBLAS DLL download."
        }
    }
} else {
    Write-Ok "cuBLAS 13 DLLs already present in $binDir"
}

Write-Step "5/7 Syncing Python Environment (uv sync)"
Push-Location $basaltDir
try {
    & uv sync
    if ($LASTEXITCODE -ne 0) { throw "uv sync failed." }
} finally {
    Pop-Location
}
Write-Ok "uv sync completed."

Write-Step "6/7 Locating / Downloading Model Pack ($modelName)"
$resolvedModel = $null
if ($ModelPath) {
    if (-not (Test-Path $ModelPath)) { throw "Provided -ModelPath does not exist: $ModelPath" }
    $resolvedModel = (Resolve-Path $ModelPath).Path
} else {
    foreach ($candidate in @(
        (Join-Path $modelsDir $modelName),
        (Join-Path $basaltDir "models\$modelName")
    )) {
        if ((Test-Path $candidate) -and ((Get-Item $candidate).Length -gt 1GB)) {
            $resolvedModel = (Resolve-Path $candidate).Path
            break
        }
    }
}

if (-not $resolvedModel) {
    if ($SkipDownload) {
        throw "Model pack not found and -SkipDownload was set."
    }
    Write-Host "Downloading $modelName from $modelRepo (~24.68 GiB)..." -ForegroundColor Yellow
    & uv tool run --from huggingface-hub hf download $modelRepo $modelName --local-dir "$modelsDir"
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "hf download exited $LASTEXITCODE; trying curl.exe resume fallback..."
        $fallbackOut = Join-Path $modelsDir $modelName
        & curl.exe -fSL -C - -o $fallbackOut $modelDirectUrl
        if ($LASTEXITCODE -ne 0) { throw "Model download failed." }
    }
    $resolvedModel = Join-Path $modelsDir $modelName
}
Write-Ok "Model ready: $resolvedModel"

Write-Step "7/7 Writing basalt_config.json, Running Doctor, Starting Server & Smoke Test"
$configPath = Join-Path $basaltDir "basalt_config.json"
$configObj = [ordered]@{
    version = 2
    models = @(
        [ordered]@{
            model = ($resolvedModel -replace '\\', '/')
            alias = "qwen4"
            gpu = 0
            "max-context" = $MaxContext
            kv = $KvMode
            "ple-io" = "direct"
            vision = "dynamic"
            temperature = 1.0
            "top-p" = 0.95
            "top-k" = 20
            "min-p" = 0.0
            "presence-penalty" = 1.0
            "repetition-penalty" = 1.0
        }
    )
    engine = [ordered]@{
        "vram-reserve-mib" = $VramReserveMib
    }
    server = [ordered]@{
        host = "127.0.0.1"
        port = $Port
    }
}
$configObj | ConvertTo-Json -Depth 5 | Set-Content -Path $configPath -Encoding UTF8

Push-Location $basaltDir
try {
    & $basaltBin doctor --config $configPath
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "basalt doctor reported issues above; check missing pieces before relying on serve."
    }
    $logOut = Join-Path $basaltDir "basalt-serve.log"
    $logErr = Join-Path $basaltDir "basalt-serve.err.log"
    $proc = Start-Process -FilePath $basaltBin -ArgumentList @("serve", "--config", $configPath, "--drafter", "mtp") -WorkingDirectory $basaltDir -RedirectStandardOutput $logOut -RedirectStandardError $logErr -WindowStyle Hidden -PassThru
    Write-Host "Started basalt.exe serve (PID $($proc.Id)) on http://127.0.0.1:$Port" -ForegroundColor Yellow
} finally {
    Pop-Location
}

$ready = $false
$healthUrl = "http://127.0.0.1:$Port/health"
for ($i = 0; $i -lt 120; $i++) {
    if ($proc.HasExited) {
        Write-Host "--- basalt-serve.err.log ---" -ForegroundColor Red
        Get-Content $logErr -Tail 40 -ErrorAction SilentlyContinue
        throw "basalt.exe exited prematurely with code $($proc.ExitCode)."
    }
    try {
        $h = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
        if ($h.loaded -eq $true -or "$($h.status)" -eq "ok" -and $null -eq $h.loaded) {
            $ready = $true
            break
        }
    } catch { }
    Start-Sleep -Seconds 2
}

if (-not $ready) {
    throw "Timed out waiting for $healthUrl to report loaded=true. Check $logOut and $logErr."
}
Write-Ok "Server healthy at $healthUrl"

$body = @{
    model = "qwen4"
    messages = @(@{ role = "user"; content = "Write a single concise sentence confirming you are running locally." })
    max_tokens = 128
    reasoning_effort = "none"
} | ConvertTo-Json -Depth 5

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$resp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/v1/chat/completions" -Method Post -ContentType "application/json" -Body $body -TimeoutSec 120
$sw.Stop()

$reply = $resp.choices[0].message.content
$toks = if ($resp.usage.completion_tokens) { [double]$resp.usage.completion_tokens } else { 0 }
$tps = if ($sw.Elapsed.TotalSeconds -gt 0 -and $toks -gt 0) { [math]::Round($toks / $sw.Elapsed.TotalSeconds, 2) } else { 0 }
Write-Ok "Reply: $reply"
Write-Ok "Smoke test: $toks tokens in $([math]::Round($sw.Elapsed.TotalSeconds, 2))s ($tps tok/s) | Server PID: $($proc.Id)"
