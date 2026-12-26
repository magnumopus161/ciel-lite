"""VieNeu-TTS v3 Turbo behind OpenAI's /v1/audio/speech, for ciel-lite.

Run it with start-tts.ps1. Every clip in <ciel-tts>/voices is a cloned voice
named after its file; a clip uploaded to POST /v1/voices is kept there, so it
survives a restart. Only put voices there that you are allowed to clone.
"""
import os
import shutil
import sys
from pathlib import Path

HOME = Path(os.environ.get("CIEL_TTS_HOME", Path.home() / "ciel-tts"))
VOICES = HOME / "voices"
CLIPS = {".wav", ".mp3", ".flac", ".ogg", ".m4a"}

os.environ.setdefault("HF_HOME", str(HOME / "hf"))
os.environ.setdefault("VIENEU_BACKEND", "onnx")
# int8 is about twice as fast as fp32 but garbles on CPUs without VNNI.
os.environ.setdefault("VIENEU_PRECISION", "int8")
# Not 8000, which half of all local servers want; the app's preset uses this.
os.environ.setdefault("PORT", "8123")
sys.path.insert(0, str(HOME / "vieneu"))

from apps import openai_speech as api  # noqa: E402  (needs the path and variables above)
from fastapi.responses import JSONResponse  # noqa: E402


@api.app.middleware("http")
async def no_browsers(request, call_next):
    # The app calls from Rust, which sends no Origin. A web page always does on
    # a POST, and it has no business enrolling voices on this machine.
    if "origin" in request.headers:
        return JSONResponse({"error": {"message": "browser requests are refused"}}, status_code=403)
    return await call_next(request)


def main():
    VOICES.mkdir(parents=True, exist_ok=True)
    tts = api.engine().tts
    enroll = tts.add_voice

    for clip in sorted(VOICES.iterdir()):
        if clip.suffix.lower() not in CLIPS:
            continue
        if clip.stem in api.engine().builtin_voices:
            api.log.warning("skipping %s: a built-in voice has that name", clip.name)
            continue
        try:
            enroll(clip.stem, clip)
        except Exception as error:  # one bad clip must not stop the server
            api.log.warning("cannot clone %s: %s", clip.name, error)

    def enroll_and_keep(name, path, **options):
        enroll(name, path, **options)
        for old in VOICES.iterdir():
            if old.stem == name and old.suffix.lower() in CLIPS:
                old.unlink()
        shutil.copyfile(path, VOICES / (name + Path(path).suffix))

    tts.add_voice = enroll_and_keep
    api.main()


if __name__ == "__main__":
    main()
