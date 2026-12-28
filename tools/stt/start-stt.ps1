param([string]$ModelDir = "$env:USERPROFILE\ciel-stt\model")
$ErrorActionPreference = 'Stop'
foreach ($name in 'model.bin', 'config.json', 'tokenizer.json') {
    if (-not (Test-Path -LiteralPath (Join-Path $ModelDir $name) -PathType Leaf)) {
        throw "Missing $name in $ModelDir. Set -ModelDir to a local multilingual faster-whisper folder. See tools/stt/README.md."
    }
}
$env:HF_HUB_OFFLINE = '1'
$env:PYTHONUTF8 = '1'
$ErrorActionPreference = 'Continue'
uv run --no-project --python 3.11 --with faster-whisper==1.2.1 --with fastapi==0.136.3 --with uvicorn==0.41.0 --with python-multipart==0.0.27 python "$PSScriptRoot\serve.py" $ModelDir
exit $LASTEXITCODE
