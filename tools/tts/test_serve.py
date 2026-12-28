import tempfile
import unittest
from pathlib import Path

from serve import safe_voice_path, save_voice_clip


class VoicePaths(unittest.TestCase):
    def test_valid_names_including_unicode(self):
        with tempfile.TemporaryDirectory() as tmp:
            voices = Path(tmp)
            self.assertEqual(safe_voice_path(voices, " Giọng Tôi ", ".wav"), voices.resolve() / "Giọng Tôi.wav")
            self.assertEqual(safe_voice_path(voices, "Mai Anh", ".MP3"), voices.resolve() / "Mai Anh.mp3")

    def test_rejects_traversal_reserved_and_bad_extensions(self):
        with tempfile.TemporaryDirectory() as tmp:
            voices = Path(tmp)
            for name in ["../evil", "a/b", "a\\b", "C:foo", "CON", "nul.wav", "COM1", "LPT9", "..", ".", "", "   ", "bad.", "bad. ", "a\nb"]:
                with self.assertRaises(ValueError, msg=f"should reject {name!r}"):
                    safe_voice_path(voices, name, ".wav")
            with self.assertRaises(ValueError):
                safe_voice_path(voices, "ok", ".exe")

    def test_replaces_existing_clip_case_insensitively(self):
        with tempfile.TemporaryDirectory() as tmp:
            voices = Path(tmp) / "voices"
            voices.mkdir()
            old = voices / "mai anh.mp3"
            old.write_bytes(b"old")
            src = Path(tmp) / "upload.wav"
            src.write_bytes(b"new")
            saved = save_voice_clip(voices, "Mai Anh", src)
            self.assertEqual(saved, voices.resolve() / "Mai Anh.wav")
            self.assertEqual(saved.read_bytes(), b"new")
            self.assertFalse(old.exists())


if __name__ == "__main__":
    unittest.main()
