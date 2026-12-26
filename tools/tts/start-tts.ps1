# Local Vietnamese/English TTS for ciel-lite: VieNeu-TTS v3 Turbo on the CPU.
#   powershell -ExecutionPolicy Bypass -File tools\tts\start-tts.ps1
# Serves http://127.0.0.1:8123/v1 until closed. The first run installs into
# %USERPROFILE%\ciel-tts (needs git and uv, downloads under 1 GB).
# Put reference clips (3-8 s, voices you may clone) in ciel-tts\voices.
$ErrorActionPreference = 'Stop'
$home_ = if ($env:CIEL_TTS_HOME) { $env:CIEL_TTS_HOME } else { Join-Path $env:USERPROFILE 'ciel-tts' }
$repo = Join-Path $home_ 'vieneu'
$python = Join-Path $repo '.venv\Scripts\python.exe'
# The commit whose server code was read and tested. Move it on purpose only.
$commit = '385394a40bfef67b7f8ee9a8880891f6c15fc28e'

function Assert-Ok($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed ($LASTEXITCODE)" } }

if (-not (Test-Path $python)) {
    if (-not (Test-Path (Join-Path $repo 'pyproject.toml'))) {
        git init -q $repo; Assert-Ok 'git init'
        git -C $repo fetch -q --depth 1 https://github.com/pnnbao97/VieNeu-TTS.git $commit; Assert-Ok 'git fetch'
        git -C $repo checkout -q FETCH_HEAD; Assert-Ok 'git checkout'
    }
    # No extras: the torch-free CPU install, versions pinned by the repo's uv.lock.
    uv sync --frozen --project $repo; Assert-Ok 'uv sync'
}

$env:PYTHONUTF8 = '1'
$env:CIEL_TTS_HOME = $home_
# The server logs to stderr, which Windows PowerShell treats as fatal under
# 'Stop' when the output is redirected.
$ErrorActionPreference = 'Continue'
& $python (Join-Path $PSScriptRoot 'serve.py')
