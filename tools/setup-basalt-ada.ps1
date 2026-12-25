# setup-basalt-ada.ps1 — Turnkey Basalt-Ada + Qwen4-STQ Setup for Windows RTX 4060
# Idempotent script with clean step banners and optional params.
# Usage: .\setup-basalt-ada.ps1 [-SkipDownload] [-ModelPath <path>]

param(
    [switch]$SkipDownload,
    [string]$ModelPath = ""
)

$ErrorActionPreference = "Stop"

# Color output helpers
function Write-Step {
    param([string]$Message)
    Write-Host "`n=== $Message ===" -ForegroundColor Cyan
}

function Write-Success {
    param([string]$Message)
    Write-Host "✓ $Message" -ForegroundColor Green
}

function Write-Warning {
    param([string]$Message)
    Write-Host "⚠ $Message" -ForegroundColor Yellow
}

function Write-Error {
    param([string]$Message)
    Write-Host "✗ $Message" -ForegroundColor Red
}

# Step 1: Check nvidia-smi
Write-Step "Step 1/6: Checking NVIDIA GPU"
try {
    $gpuInfo = & nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader,nounits 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "nvidia-smi failed"
    }
    
    $gpuParts = $gpuInfo -split ','
    $gpuName = $gpuParts[0].Trim()
    $vramMb = [int]$gpuParts[1].Trim()
    $driverVersion = $gpuParts[2].Trim()
    $vramGb = [math]::Round($vramMb / 1024, 1)
    
    Write-Success "GPU: $gpuName"
    Write-Success "VRAM: ${vramGb}GB (${vramMb}MB)"
    Write-Success "Driver: $driverVersion"
    
    if ($vramGb -lt 7.5) {
        Write-Warning "RTX 4060 with 8GB VRAM recommended. Current: ${vramGb}GB"
    }
} catch {
    Write-Error "nvidia-smi not found or failed. Ensure NVIDIA drivers are installed."
    exit 1
}

# Step 2: Install/verify uv
Write-Step "Step 2/6: Checking uv (Python runtime manager)"
$uvInstalled = $false
try {
    $uvVersion = & uv --version 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Success "uv already installed: $uvVersion"
        $uvInstalled = $true
    }
} catch {
    # uv not found, will install below
}

if (-not $uvInstalled) {
    Write-Host "Installing uv..." -ForegroundColor Yellow
    try {
        # Download and run uv installer
        $installerScript = Invoke-WebRequest -Uri "https://astral.sh/uv/install.ps1" -UseBasicParsing
        Invoke-Expression $installerScript.Content
        
        # Refresh PATH
        $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
        
        Write-Success "uv installed successfully"
    } catch {
        Write-Error "Failed to install uv: $_"
        exit 1
    }
}

# Step 3: Download Basalt-Ada runtime
Write-Step "Step 3/6: Setting up Basalt-Ada runtime"
$appDataDir = "$env:APPDATA\com.pixelcrowgames.iris-app"
$runtimesDir = "$appDataDir\runtimes"
$basaltDir = "$runtimesDir\basalt-ada"
$basaltBin = "$basaltDir\bin\basalt.exe"

if (-not $SkipDownload) {
    if (Test-Path $basaltBin) {
        Write-Success "Basalt-Ada already installed at: $basaltDir"
    } else {
        Write-Host "Creating directory structure..." -ForegroundColor Yellow
        New-Item -ItemType Directory -Force -Path $basaltDir | Out-Null
        New-Item -ItemType Directory -Force -Path "$basaltDir\bin" | Out-Null
        
        Write-Host "Downloading Basalt-Ada from KurrynDev13/Basalt-Ada..." -ForegroundColor Yellow
        try {
            # Download latest release (adjust URL as needed)
            $releaseUrl = "https://github.com/KurrynDev13/Basalt-Ada/releases/latest/download/basalt-windows-x64.zip"
            $zipPath = "$env:TEMP\basalt-windows-x64.zip"
            
            Invoke-WebRequest -Uri $releaseUrl -OutFile $zipPath -UseBasicParsing
            
            Write-Host "Extracting..." -ForegroundColor Yellow
            Expand-Archive -Path $zipPath -DestinationPath $basaltDir -Force
            
            Remove-Item $zipPath -Force
            
            Write-Success "Basalt-Ada extracted to: $basaltDir"
        } catch {
            Write-Error "Failed to download/extract Basalt-Ada: $_"
            exit 1
        }
    }
} else {
    Write-Warning "Skipping download (-SkipDownload flag)"
    if (-not (Test-Path $basaltBin)) {
        Write-Error "Basalt-Ada not found at $basaltBin and -SkipDownload was specified"
        exit 1
    }
}

# Step 4: Download cuBLAS DLLs (with confirmation)
Write-Step "Step 4/6: Checking cuBLAS DLLs"
$cublasDir = "$basaltDir\bin"
$cublas64 = "$cublasDir\cublas64_13.dll"
$cublasLt64 = "$cublasDir\cublasLt64_13.dll"

if ((Test-Path $cublas64) -and (Test-Path $cublasLt64)) {
    Write-Success "cuBLAS DLLs already present"
} else {
    Write-Host "` cuBLAS DLLs required for GPU acceleration" -ForegroundColor Yellow
    Write-Host "Source: NVIDIA official CUDA redistribution archive" -ForegroundColor Yellow
    $confirm = Read-Host "Download cublas64_13.dll and cublasLt64_13.dll? (y/n)"
    
    if ($confirm -eq "y" -or $confirm -eq "Y") {
        try {
            $cublasUrl = "https://developer.download.nvidia.com/compute/cuda/redist/libcublas/windows-x86_64/"
            
            Write-Host "Downloading cublas64_13.dll..." -ForegroundColor Yellow
            Invoke-WebRequest -Uri "$cublasUrl/cublas64_13.dll" -OutFile $cublas64 -UseBasicParsing
            
            Write-Host "Downloading cublasLt64_13.dll..." -ForegroundColor Yellow
            Invoke-WebRequest -Uri "$cublasUrl/cublasLt64_13.dll" -OutFile $cublasLt64 -UseBasicParsing
            
            Write-Success "cuBLAS DLLs downloaded"
        } catch {
            Write-Warning "Failed to download cuBLAS DLLs: $_"
            Write-Warning "You may need to install CUDA toolkit separately"
        }
    } else {
        Write-Warning "Skipped cuBLAS download. GPU acceleration may not work."
    }
}

# Step 5: Run uv sync and basalt doctor
Write-Step "Step 5/6: Running environment setup"
try {
    Set-Location $basaltDir
    
    Write-Host "Running uv sync..." -ForegroundColor Yellow
    & uv sync
    if ($LASTEXITCODE -ne 0) {
        throw "uv sync failed"
    }
    Write-Success "uv sync completed"
    
    Write-Host "Running basalt.exe doctor..." -ForegroundColor Yellow
    & $basaltBin doctor
    if ($LASTEXITCODE -ne 0) {
        throw "basalt doctor failed"
    }
    Write-Success "basalt doctor passed"
} catch {
    Write-Error "Environment setup failed: $_"
    exit 1
}

# Step 6: Download Qwen4-STQ model pack
Write-Step "Step 6/6: Setting up Qwen4-STQ model"
if ($ModelPath -ne "") {
    if (Test-Path $ModelPath) {
        Write-Success "Using provided model path: $ModelPath"
        $modelPackPath = $ModelPath
    } else {
        Write-Error "Specified model path does not exist: $ModelPath"
        exit 1
    }
} else {
    $modelsDir = "$appDataDir\models"
    New-Item -ItemType Directory -Force -Path $modelsDir | Out-Null
    
    $modelName = "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt"
    $modelPackPath = "$modelsDir\$modelName"
    
    if (Test-Path $modelPackPath) {
        Write-Success "Model pack already exists: $modelPackPath"
    } else {
        Write-Host "Downloading $modelName from Hugging Face..." -ForegroundColor Yellow
        try {
            $hfUrl = "https://huggingface.co/KurrynDev13/Basalt-Ada/resolve/main/$modelName"
            $partPath = "$modelPackPath.part"
            
            # Use .part file for resume safety
            Invoke-WebRequest -Uri $hfUrl -OutFile $partPath -UseBasicParsing
            
            # Rename to final path
            Move-Item -Force $partPath $modelPackPath
            
            $fileSize = (Get-Item $modelPackPath).Length
            $fileSizeGB = [math]::Round($fileSize / 1GB, 2)
            Write-Success "Downloaded ${fileSizeGB}GB model pack"
        } catch {
            Write-Error "Failed to download model pack: $_"
            exit 1
        }
    }
}

# Final step: Start server and run smoke test
Write-Step "Bonus: Starting Basalt-Ada server and running smoke test"
try {
    Write-Host "Starting basalt.exe serve on 127.0.0.1:8080..." -ForegroundColor Yellow
    
    # Build launch command with flags from catalog
    $launchArgs = @(
        "serve",
        $modelPackPath,
        "--port", "8080",
        "--drafter", "mtp",
        "--ple-io", "direct",
        "--kv", "int8",
        "--vision", "dynamic"
    )
    
    $process = Start-Process -FilePath $basaltBin -ArgumentList $launchArgs -PassThru -NoNewWindow
    
    Write-Host "Waiting for server to be healthy..." -ForegroundColor Yellow
    $maxAttempts = 30
    $attempt = 0
    $healthy = $false
    
    while ($attempt -lt $maxAttempts -and -not $healthy) {
        Start-Sleep -Seconds 2
        $attempt++
        
        try {
            $healthResponse = Invoke-WebRequest -Uri "http://127.0.0.1:8080/health" -UseBasicParsing -TimeoutSec 2
            if ($healthResponse.StatusCode -eq 200) {
                $healthy = $true
                Write-Success "Server is healthy (attempt $attempt/$maxAttempts)"
            }
        } catch {
            # Still waiting
        }
    }
    
    if (-not $healthy) {
        throw "Server did not become healthy within $($maxAttempts * 2) seconds"
    }
    
    # Run smoke test
    Write-Host "`Running smoke test..." -ForegroundColor Yellow
    $smokeTestBody = @{
        model = "qwen4-stq"
        messages = @(
            @{
                role = "user"
                content = "Say 'Basalt-Ada smoke test successful' and nothing else."
            }
        )
        stream = $false
        max_tokens = 50
    } | ConvertTo-Json -Depth 10
    
    $startTime = Get-Date
    $smokeResponse = Invoke-RestMethod -Uri "http://127.0.0.1:8080/v1/chat/completions" `
        -Method Post `
        -Body $smokeTestBody `
        -ContentType "application/json" `
        -TimeoutSec 60
    $endTime = Get-Date
    
    $elapsed = ($endTime - $startTime).TotalSeconds
    $tokensPerSec = if ($smokeResponse.usage.completion_tokens -gt 0) {
        [math]::Round($smokeResponse.usage.completion_tokens / $elapsed, 1)
    } else {
        "N/A"
    }
    
    Write-Success "Smoke test completed in ${elapsed}s"
    Write-Success "Tokens/sec: $tokensPerSec"
    Write-Success "Response: $($smokeResponse.choices[0].message.content)"
    
    Write-Host "`n=== SETUP COMPLETE ===" -ForegroundColor Green
    Write-Host "Basalt-Ada is running at http://127.0.0.1:8080" -ForegroundColor Green
    Write-Host "Iris will auto-detect it on next launch." -ForegroundColor Green
    
} catch {
    Write-Error "Smoke test failed: $_"
    Write-Warning "Server may still be running. Check process list or restart manually."
    exit 1
}