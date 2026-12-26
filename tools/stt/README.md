# Local speech recognition on Windows

Install uv and supply a complete multilingual faster-whisper (CTranslate2) model directory, for example a local copy of Systran/faster-whisper-small. Keep all its files together, including model.bin, config.json and tokenizer.json. English-only .en models cannot recognize Vietnamese.

From the repository root in PowerShell, run

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\stt\start-stt.ps1 -ModelDir "D:\Models\faster-whisper-small"
```

Without -ModelDir the script checks %USERPROFILE%\ciel-stt\model. Missing files stop startup before uv runs. The first launch may fetch Python and packages. The service loads only local model files and uses CPU int8. Wait for Uvicorn to start, leave the window open and press Ctrl+C to stop. If port 8081 is busy, check which service owns it before recording.

In Settings → Listening, choose **Fill in local Whisper**. Leave the language blank for detection or enter **vi** or **en** for short clips. Save enables push to talk and deletes the saved transcription key. Keep a separate copy if you plan to switch back to a cloud provider. Speech controls playback separately.

The service accepts multipart POST requests at http://127.0.0.1:8081/v1/audio/transcriptions with file (mono PCM16 WAV, 8–96 kHz, up to five minutes), model=whisper-1, response_format=json and optional language. Provide Content-Length and keep the request under 16 MiB. Success returns {"text":"..."}. A 503 means another recording is running.

Only transcription runs locally. Ciel may still send recognized text to your configured chat provider. The loopback endpoint requires no key. Do not expose it through a proxy.

Run the API tests with synthetic audio and a mock engine, without model weights

```powershell
uv run --no-project --python 3.11 --with fastapi==0.136.3 --with python-multipart==0.0.27 --with httpx==0.28.1 python -B tools/stt/test_serve.py
```
