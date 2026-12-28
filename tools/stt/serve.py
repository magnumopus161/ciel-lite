"""Loopback-only transcription for Ciel's mono PCM recordings."""
import io
import sys
import wave
from pathlib import Path
from threading import Lock

from fastapi import FastAPI, File, Form, HTTPException, Request


def create_app(engine):
    app = FastAPI()
    busy = Lock()

    @app.middleware("http")
    async def limit_upload(request: Request, call_next):
        from fastapi.responses import JSONResponse

        if "origin" in request.headers:
            return JSONResponse({"detail": "Browser requests are refused."}, 403)
        if request.method == "POST":
            size = request.headers.get("content-length", "")
            if not size.isdigit() or len(size) > 8 or int(size) > 25 * 1024 * 1024:
                return JSONResponse({"detail": "Provide Content-Length up to 25 MiB."}, 413)
        return await call_next(request)

    @app.post("/v1/audio/transcriptions")
    def transcribe(file: bytes = File(), model: str = Form(),
                   language: str = Form(""), response_format: str = Form("json")):
        if model != "whisper-1" or response_format != "json":
            raise HTTPException(400, "Use model whisper-1 and response_format json.")
        if language not in ("", "vi", "en"):
            raise HTTPException(400, "Use vi, en, or omit language for detection.")
        try:
            with wave.open(io.BytesIO(file)) as wav:
                frames = wav.getnframes()
                if (wav.getnchannels() != 1 or wav.getsampwidth() != 2
                        or not 8000 <= wav.getframerate() <= 96000
                        or not 0 < frames <= 300 * wav.getframerate()
                        or len(wav.readframes(frames)) != frames * 2):
                    raise ValueError
        except (wave.Error, EOFError, ValueError):
            raise HTTPException(400, "Expected mono PCM16 WAV, 8–96 kHz, up to 5 minutes.")
        if not busy.acquire(blocking=False):
            raise HTTPException(503, "Whisper is busy. Try again shortly.")
        try:
            segments, _ = engine.transcribe(io.BytesIO(file), language=language or None)
            return {"text": "".join(segment.text for segment in segments).strip()}
        except Exception as error:
            raise HTTPException(500, "Local Whisper could not transcribe this recording.") from error
        finally:
            busy.release()

    return app


if __name__ == "__main__":
    import uvicorn
    from faster_whisper import WhisperModel

    folder = Path(sys.argv[1]).resolve()
    try:
        engine = WhisperModel(str(folder), device="cpu", compute_type="int8", local_files_only=True)
    except Exception as error:
        sys.exit(f"Cannot load Whisper from {folder}: {error}")
    if not engine.model.is_multilingual:
        sys.exit("Use a multilingual Whisper model for Vietnamese and English.")
    uvicorn.run(create_app(engine), host="127.0.0.1", port=8081, access_log=False)
