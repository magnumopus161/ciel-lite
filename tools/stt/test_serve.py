import io
import unittest
import wave
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi.testclient import TestClient
from serve import create_app


class Transcription(unittest.TestCase):
    def setUp(self):
        self.engine = Mock()
        self.engine.transcribe.return_value = ([SimpleNamespace(text=" Xin"), SimpleNamespace(text=" chào ")], None)
        self.client = TestClient(create_app(self.engine))
        audio = io.BytesIO()
        with wave.open(audio, "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", ""))
            wav.writeframes(bytes(3200))
        self.audio = audio.getvalue()

    def post(self, **fields):
        return self.client.post("/v1/audio/transcriptions",
                                files={"file": ("speech.wav", self.audio, "audio/wav")},
                                data={"model": "whisper-1", "response_format": "json", **fields})

    def test_languages(self):
        for language in ("vi", "en", None):
            response = self.post(**({"language": language} if language else {}))
            self.assertEqual(response.json(), {"text": "Xin chào"})
            args, kwargs = self.engine.transcribe.call_args
            self.assertEqual(args[0].read(), self.audio)
            self.assertEqual(kwargs["language"], language)

    def test_bad_input(self):
        for fields in ({"language": "xx"}, {"model": "other"}, {"response_format": "srt"}):
            self.assertEqual(self.post(**fields).status_code, 400)
        self.audio = b"not audio"
        self.assertEqual(self.post().status_code, 400)
        self.engine.transcribe.assert_not_called()

    def test_recovery(self):
        self.engine.transcribe.side_effect = RuntimeError()
        self.assertEqual(self.post().status_code, 500)
        self.engine.transcribe.side_effect = None
        self.assertEqual(self.post().status_code, 200)

    def test_refuses_browser_origin(self):
        response = self.client.post(
            "/v1/audio/transcriptions",
            headers={"Origin": "https://evil.example"},
            files={"file": ("speech.wav", self.audio, "audio/wav")},
            data={"model": "whisper-1", "response_format": "json"},
        )
        self.assertEqual(response.status_code, 403)


if __name__ == "__main__":
    unittest.main()
