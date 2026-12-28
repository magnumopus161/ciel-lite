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
RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
FORBIDDEN_CHARS = set('/\\:*?"<>|\0')

os.environ.setdefault("HF_HOME", str(HOME / "hf"))
os.environ.setdefault("VIENEU_BACKEND", "onnx")
# int8 is about twice as fast as fp32 but garbles on CPUs without VNNI.
os.environ.setdefault("VIENEU_PRECISION", "int8")
# Not 8000, which half of all local servers want; the app's preset uses this.
os.environ.setdefault("PORT", "8123")


def safe_voice_path(voices_dir: Path, name: str, suffix: str) -> Path:
    cleaned = name.strip()
    if not (1 <= len(cleaned) <= 64):
        raise ValueError("voice name must be 1 to 64 characters")
    if cleaned in {".", ".."} or cleaned.endswith((".", " ")):
        raise ValueError("invalid voice name")
    if any(ord(ch) < 32 or ch in FORBIDDEN_CHARS for ch in cleaned):
        raise ValueError("voice name contains forbidden characters")
    if cleaned.split(".", 1)[0].upper() in RESERVED_NAMES:
        raise ValueError("voice name is reserved on Windows")
    ext = suffix.lower()
    if ext not in CLIPS:
        raise ValueError(f"unsupported audio extension: {suffix}")
    base = voices_dir.resolve()
    target = (base / (cleaned + ext)).resolve()
    if target.parent != base:
        raise ValueError("invalid voice path")
    return target


def save_voice_clip(voices_dir: Path, name: str, source_path: Path) -> Path:
    target = safe_voice_path(voices_dir, name, source_path.suffix)
    wanted = name.strip().casefold()
    for old in voices_dir.iterdir():
        if old.stem.casefold() == wanted and old.suffix.lower() in CLIPS:
            old.unlink()
    shutil.copyfile(source_path, target)
    return target


def main():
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
        src = Path(path)
        safe_voice_path(VOICES, name, src.suffix)
        enroll(name.strip(), path, **options)
        save_voice_clip(VOICES, name, src)

    tts.add_voice = enroll_and_keep
    api.main()


if __name__ == "__main__":
    main()
