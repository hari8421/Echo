import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from echo_agent.config import Config
from echo_agent.llm import LLM


class FakeStream:
    headers = {"Content-Type": "text/event-stream"}

    def __init__(self, chunks):
        self.lines = iter(
            [("data: " + json.dumps(chunk) + "\n\n").encode("utf-8") for chunk in chunks]
        )

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def readline(self):
        return next(self.lines, b"")


class LlmStreamTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Config(
            home=Path(self.tmp.name),
            provider="openai",
            base_url="http://127.0.0.1:1234/v1",
            model="local-model",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_stream_requests_usage_and_reads_final_chunk(self):
        chunks = [
            {"choices": [{"delta": {"content": "Hello"}}]},
            {
                "choices": [],
                "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
            },
        ]
        with patch("echo_agent.llm._stream_open", return_value=FakeStream(chunks)) as opened:
            result = LLM(self.cfg).stream_chat([{"role": "user", "content": "Hi"}])
        payload = opened.call_args.args[1]
        self.assertTrue(payload["stream"])
        self.assertEqual(payload["stream_options"], {"include_usage": True})
        self.assertEqual(result["content"], "Hello")
        self.assertEqual(result["usage"]["total_tokens"], 7)


if __name__ == "__main__":
    unittest.main()
