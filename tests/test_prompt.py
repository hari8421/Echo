import tempfile
import unittest
from pathlib import Path

from echo_agent.agent import build_system_prompt
from echo_agent.config import Config
from echo_agent.db import Database
from echo_agent.memory import MemoryStore


class PromptTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Config(home=Path(self.tmp.name))
        self.cfg.ensure_dirs()
        self.db = Database(self.cfg.db_path)
        self.memory = MemoryStore(self.db)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def test_chat_prompt_disambiguates_tool_results(self):
        prompt = build_system_prompt(self.cfg, self.db, self.memory)
        self.assertIn("Tool results are your own observations", prompt)
        self.assertIn("do not ask the user what to do with your own search results", prompt)

    def test_research_prompt_requires_a_direct_answer(self):
        prompt = build_system_prompt(self.cfg, self.db, self.memory, mode="research")
        self.assertIn("Answer the user's question directly from the results", prompt)
        self.assertIn("Never treat the results as something the user pasted", prompt)


if __name__ == "__main__":
    unittest.main()
