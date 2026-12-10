import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from echo_agent.agent import Agent, _looks_like_tool_call
from echo_agent.config import Config
from echo_agent.db import Database
from echo_agent.docs import DocStore
from echo_agent.memory import MemoryStore
from echo_agent.tools import ToolRunner

from tests.fakes import FakeLLM


class AgentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Config(home=Path(self.tmp.name), max_tool_steps=4)
        self.cfg.ensure_dirs()
        self.db = Database(self.cfg.db_path)
        self.store = DocStore(self.cfg, self.db)
        self.memory = MemoryStore(self.db)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def test_new_session_ids_do_not_collide_within_the_same_second(self):
        with patch("echo_agent.agent.datetime") as fixed:
            fixed.now.return_value.strftime.return_value = "20261210-120000"
            first = Agent(self.cfg, self.db, self.store, self.memory, llm=FakeLLM())
            second = Agent(self.cfg, self.db, self.store, self.memory, llm=FakeLLM())
        self.assertNotEqual(first.session, second.session)
        self.assertTrue(first.session.startswith("chat-20261210-120000-"))
        self.assertTrue(second.session.startswith("chat-20261210-120000-"))

    def test_chat_runs_tool_then_answers(self):
        llm = FakeLLM(
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "name": "create_doc",
                        "arguments": {
                            "title": "Kyoto trip",
                            "content": "Visit in April.",
                            "tags": "travel",
                        },
                    }
                ],
            },
            {"content": "Saved your Kyoto trip plan.", "tool_calls": []},
        )
        agent = Agent(self.cfg, self.db, self.store, self.memory, llm=llm)
        answer = agent.chat("Plan my Kyoto trip")
        self.assertIn("Saved", answer)
        doc = self.store.get("kyoto-trip")
        self.assertIsNotNone(doc)
        self.assertEqual(doc.tags, ["travel"])
        # The tool result must be fed back to the model.
        second_call_messages = llm.calls[1]["messages"]
        self.assertTrue(any(m.get("role") == "tool" for m in second_call_messages))
        reminder = second_call_messages[-1]
        self.assertEqual(reminder["role"], "user")
        self.assertIn("results from your own tool calls", reminder["content"])
        self.assertIn("Plan my Kyoto trip", reminder["content"])

    def test_tool_call_markup_is_recovered_as_prose(self):
        llm = FakeLLM(
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "name": "create_doc",
                        "arguments": {"title": "Note", "content": "Body", "tags": "test"},
                    }
                ],
            },
            {"content": "<toolcall> <function=websearch> </function> </tool_call>", "tool_calls": []},
            {"content": "Here is the prose answer.", "tool_calls": []},
        )
        agent = Agent(self.cfg, self.db, self.store, self.memory, llm=llm)
        answer = agent.chat("What is the answer?")
        self.assertEqual(answer, "Here is the prose answer.")
        self.assertTrue(_looks_like_tool_call("<toolcall>"))
        self.assertFalse(_looks_like_tool_call("A normal answer."))

    def test_evidence_fallback_when_model_still_emits_markup(self):
        llm = FakeLLM(
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "name": "web_search",
                        "arguments": {"query": "h1b india"},
                    }
                ],
            },
            {"content": "<toolcall>web_search</tool_call>", "tool_calls": []},
            {"content": "<toolcall>web_search</tool_call>", "tool_calls": []},
        )
        results = [SimpleNamespace(title="USCIS", url="https://uscis.example", snippet="Dates")]
        with patch("echo_agent.tools.research.web_search", return_value=results):
            agent = Agent(self.cfg, self.db, self.store, self.memory, llm=llm)
            answer = agent.chat("Any slots?")
        self.assertIn("could not get a clean final answer", answer)
        self.assertIn("https://uscis.example", answer)

    def test_research_call_cap_forces_an_answer(self):
        self.cfg.max_tool_steps = 6
        calls = [
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_%d" % index,
                        "name": "web_search",
                        "arguments": {"query": "question %d" % index},
                    }
                ],
            }
            for index in range(4)
        ]
        calls.append({"content": "Here is the answer.", "tool_calls": []})
        llm = FakeLLM(*calls)
        results = [SimpleNamespace(title="Source", url="https://example.com", snippet="Snippet")]
        with patch("echo_agent.tools.research.web_search", return_value=results):
            agent = Agent(self.cfg, self.db, self.store, self.memory, llm=llm)
            answer = agent.chat("What is the answer?")
        self.assertEqual(answer, "Here is the answer.")
        self.assertEqual(len(llm.calls), 5)
        self.assertEqual(llm.calls[-1]["tools"], [])
        self.assertIn("Stop using tools now", llm.calls[-1]["messages"][-1]["content"])

    def test_reasoning_is_streamed_and_persisted(self):
        class ReasoningLLM:
            def chat(self, messages, tools=None):
                return {"content": "answer", "reasoning": "because", "tool_calls": []}

            def stream_chat(self, messages, tools=None, emit=None):
                if emit:
                    emit("reasoning", "let me think")
                    emit("token", "answer")
                return {"content": "answer", "reasoning": "let me think", "tool_calls": []}

        agent = Agent(self.cfg, self.db, self.store, self.memory, llm=ReasoningLLM())
        events = []
        agent.chat_stream("question", lambda kind, payload: events.append((kind, payload)))

        self.assertIn(("reasoning", {"text": "let me think"}), events)
        done = [payload for kind, payload in events if kind == "done"][-1]
        self.assertEqual(done["reasoning"], "let me think")
        rows = self.db.session_messages(agent.session, limit=10)
        meta = json.loads(rows[-1]["meta"] or "{}")
        self.assertEqual(meta["reasoning"], "let me think")

    def test_tool_errors_are_reported_to_model(self):
        runner = ToolRunner(self.cfg, self.db, self.store, self.memory, FakeLLM())
        result = runner.run("read_doc", {"doc": "missing"})
        self.assertIn("error", result)

    def test_extract_memories(self):
        llm = FakeLLM(
            {
                "content": '[{"text": "User is planning a Kyoto trip in April", "kind": "project", "tags": "travel"}]',
                "tool_calls": [],
            }
        )
        agent = Agent(self.cfg, self.db, self.store, self.memory, llm=llm)
        agent.history = [
            {"role": "user", "content": "I am planning a Kyoto trip in April."},
            {"role": "assistant", "content": "Nice, I saved the plan."},
        ]
        stored = agent.extract_memories()
        self.assertEqual(len(stored), 1)
        self.assertEqual(self.memory.count(), 1)
        self.assertEqual(stored[0].kind, "project")

    def test_tool_dispatch_creates_and_searches(self):
        runner = ToolRunner(self.cfg, self.db, self.store, self.memory, FakeLLM())
        created = runner.run(
            "create_doc",
            {"title": "Budget", "content": "The quarterly budget is 5000 dollars.", "tags": "finance"},
        )
        self.assertIn("budget", created)
        found = runner.run("search_docs", {"query": "quarterly budget"})
        self.assertIn("Budget", found)
        read = runner.run("read_doc", {"doc": "budget"})
        self.assertIn("5000", read)

    def test_memory_tools(self):
        runner = ToolRunner(self.cfg, self.db, self.store, self.memory, FakeLLM())
        runner.run("remember", {"text": "Prefers dark mode", "kind": "preference"})
        recalled = runner.run("recall", {"query": "dark"})
        self.assertIn("Prefers dark mode", recalled)


if __name__ == "__main__":
    unittest.main()
