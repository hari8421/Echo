import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from echo_agent.config import Config
from echo_agent.llm import LLM


class LlmPingTests(unittest.TestCase):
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

    def test_openai_compatible_models_are_returned(self):
        response = {
            "data": [
                {"id": "local-model", "object": "model"},
                {"id": "other-model", "object": "model"},
            ]
        }
        with patch("echo_agent.llm._get", return_value=response) as get:
            info = LLM(self.cfg).ping()
        self.assertEqual(info["models"], ["local-model", "other-model"])
        self.assertTrue(info["model_present"])
        self.assertIn("/v1/models", get.call_args.args[0])

    def test_missing_configured_model_is_reported(self):
        with patch("echo_agent.llm._get", return_value={"data": [{"id": "other"}]}):
            info = LLM(self.cfg).ping()
        self.assertEqual(info["models"], ["other"])
        self.assertFalse(info["model_present"])

    def test_unexpected_model_payload_is_tolerated(self):
        with patch("echo_agent.llm._get", return_value={}):
            info = LLM(self.cfg).ping()
        self.assertEqual(info["models"], [])
        self.assertTrue(info["model_present"])

    def test_empty_model_list_is_reported_as_missing(self):
        with patch("echo_agent.llm._get", return_value={"data": []}):
            info = LLM(self.cfg).ping()
        self.assertEqual(info["models"], [])
        self.assertFalse(info["model_present"])


if __name__ == "__main__":
    unittest.main()
