import json
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

from echo_agent import ui
from echo_agent.config import Config
from echo_agent.db import Database
from echo_agent.docs import DocStore
from echo_agent.memory import MemoryStore


class FastLLM:
    """Streams two tokens, then returns a complete answer."""

    def __init__(self, cfg):
        self.cfg = cfg

    def chat(self, messages, tools=None):
        return {"content": "Hello world", "tool_calls": []}

    def stream_chat(self, messages, tools=None, emit=None):
        if emit:
            emit("token", "Hello")
            emit("token", " world")
        return {"content": "Hello world", "tool_calls": [], "usage": {"total_tokens": 9}}


class CapturingLLM(FastLLM):
    """FastLLM that records the exact messages sent to the model."""

    messages = []

    def stream_chat(self, messages, tools=None, emit=None):
        CapturingLLM.messages = messages
        return super().stream_chat(messages, tools=tools, emit=emit)


class ToolLLM:
    """First call asks for a plan update, second call answers."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.calls = 0

    def chat(self, messages, tools=None):
        return {"content": "unused", "tool_calls": []}

    def stream_chat(self, messages, tools=None, emit=None):
        self.calls += 1
        if self.calls == 1:
            return {
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_plan",
                        "name": "update_plan",
                        "arguments": {
                            "steps": [
                                {"title": "Inspect the request", "status": "done"},
                                {"title": "Draft the answer", "status": "in_progress"},
                            ]
                        },
                    }
                ],
                "usage": {},
            }
        if emit:
            emit("token", "Finished")
        return {"content": "Finished", "tool_calls": [], "usage": {"total_tokens": 12}}


class ControlledLLM:
    """Streams until the test asks it to stop."""

    started = threading.Event()

    def __init__(self, cfg):
        self.cfg = cfg

    def chat(self, messages, tools=None):
        return {"content": "unused", "tool_calls": []}

    def stream_chat(self, messages, tools=None, emit=None):
        if emit:
            emit("token", "partial")
        ControlledLLM.started.set()
        for _ in range(200):
            time.sleep(0.01)
            if emit:
                emit("token", "x")
        return {"content": "partial", "tool_calls": []}


class StreamingUITests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Config(home=Path(self.tmp.name), llm_retries=0, llm_retry_delay=0)
        self.cfg.ensure_dirs()
        self.db = Database(self.cfg.db_path)
        self.store = DocStore(self.cfg, self.db)
        self.memory = MemoryStore(self.db)
        self.httpd = ui.serve(self.cfg, port=0)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        ControlledLLM.started.clear()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)
        self.db.close()
        self.tmp.cleanup()

    def _post(self, path, payload, timeout=10):
        req = urllib.request.Request(
            self.base + path,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _get(self, path):
        with urllib.request.urlopen(self.base + path, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _read_stream(self, payload, events):
        req = urllib.request.Request(
            self.base + "/api/chat/stream",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            for line in resp:
                if line.strip():
                    events.append(json.loads(line.decode("utf-8")))

    def test_stream_emits_tokens_and_persists_metadata(self):
        events = []
        with patch("echo_agent.agent.LLM", FastLLM):
            self._read_stream({"message": "hi", "session": "stream-ok", "stream_id": "s-ok"}, events)
        types = [event["type"] for event in events]
        self.assertIn("token", types)
        self.assertIn("done", types)
        done = [event for event in events if event["type"] == "done"][-1]
        self.assertEqual(done["answer"], "Hello world")
        self.assertEqual(done["usage"]["total_tokens"], 9)
        state = self._get("/api/state?session=stream-ok")
        self.assertEqual(state["messages"][-1]["content"], "Hello world")
        self.assertEqual(state["messages"][-1]["meta"]["usage"]["total_tokens"], 9)
        self.assertIn("id", state["messages"][-1])

    def test_attachment_text_reaches_model_but_not_the_persisted_bubble(self):
        secret = "ATTACHMENT-SECRET-BODY"
        events = []
        with patch("echo_agent.agent.LLM", CapturingLLM):
            self._read_stream(
                {
                    "message": "summarize this",
                    "session": "stream-attach",
                    "stream_id": "s-attach",
                    "attachments": [{"name": "notes.txt", "content": secret}],
                },
                events,
            )
        sent = "\n".join(str(message.get("content") or "") for message in CapturingLLM.messages)
        self.assertIn(secret, sent)

        state = self._get("/api/state?session=stream-attach")
        user = state["messages"][0]
        self.assertEqual(user["role"], "user")
        self.assertEqual(user["content"], "summarize this\n\n[Attached: notes.txt]")
        self.assertNotIn(secret, user["content"])

    def test_state_never_reports_a_deleted_session(self):
        self.db.upsert_session("chat-old", "Old chat", "2026-01-01T00:00:00", "2026-01-01T00:00:00")
        self.db.add_message("chat-old", "user", "older", "2026-01-01T00:00:01")
        self.db.upsert_session("chat-new", "New chat", "2026-01-02T00:00:00", "2026-01-02T00:00:00")
        self.db.add_message("chat-new", "user", "newer", "2026-01-02T00:00:01")

        deleted = self._post("/api/chat/delete", {"session": "chat-new"})
        self.assertEqual(deleted["deleted"], "chat-new")

        state = self._get("/api/state?session=chat-new")
        self.assertEqual(state["session"], "chat-old")
        self.assertEqual([message["content"] for message in state["messages"]], ["older"])

    def test_stream_reports_plan_and_tool_events(self):
        events = []
        with patch("echo_agent.agent.LLM", ToolLLM):
            self._read_stream({"message": "plan it", "session": "stream-tools", "stream_id": "s-tools"}, events)
        types = [event["type"] for event in events]
        self.assertIn("tool_start", types)
        self.assertIn("tool_end", types)
        self.assertIn("plan", types)
        self.assertIn("done", types)
        plan_event = [event for event in events if event["type"] == "plan"][-1]
        self.assertEqual(plan_event["plan"][0]["status"], "done")
        tool_end = [event for event in events if event["type"] == "tool_end"][-1]
        self.assertEqual(tool_end["name"], "update_plan")
        self.assertEqual(tool_end["status"], "ok")
        state = self._get("/api/state?session=stream-tools")
        self.assertEqual(len(state["messages"][-1]["meta"]["trace"]), 1)
        self.assertEqual(state["plan"][0]["title"], "Inspect the request")

    def test_stop_event_persists_a_stopped_partial(self):
        events = []
        errors = []

        def read():
            try:
                self._read_stream(
                    {"message": "keep going", "session": "stream-stop", "stream_id": "s-stop"},
                    events,
                )
            except Exception as exc:  # pragma: no cover - surfaced by the assertion
                errors.append(exc)

        with patch("echo_agent.agent.LLM", ControlledLLM):
            reader = threading.Thread(target=read)
            reader.start()
            self.assertTrue(ControlledLLM.started.wait(5), "the model never started")
            stopped = self._post("/api/chat/stop", {"stream": "s-stop"})
            self.assertTrue(stopped["stopped"])
            reader.join(timeout=10)
        self.assertFalse(reader.is_alive())
        self.assertEqual(errors, [])
        state = self._get("/api/state?session=stream-stop")
        assistant = state["messages"][-1]
        self.assertEqual(assistant["role"], "assistant")
        self.assertIn("Stopped by user", assistant["content"])
        self.assertEqual(assistant["meta"]["status"], "stopped")

    def test_stop_unknown_stream_is_safe(self):
        stopped = self._post("/api/chat/stop", {"stream": "missing"})
        self.assertFalse(stopped["stopped"])

    def test_rewind_replaces_a_previous_turn(self):
        self.db.upsert_session("stream-rewind", "Old title", "2026-01-01T00:00:00", "2026-01-01T00:00:00")
        first = self.db.add_message("stream-rewind", "user", "old question", "2026-01-01T00:00:01")
        self.db.add_message("stream-rewind", "assistant", "old answer", "2026-01-01T00:00:02")
        events = []
        with patch("echo_agent.agent.LLM", FastLLM):
            self._read_stream(
                {
                    "message": "new question",
                    "session": "stream-rewind",
                    "stream_id": "s-rewind",
                    "rewind": first,
                },
                events,
            )
        state = self._get("/api/state?session=stream-rewind")
        self.assertEqual([message["role"] for message in state["messages"]], ["user", "assistant"])
        self.assertEqual(state["messages"][0]["content"], "new question")
        self.assertEqual(state["messages"][1]["content"], "Hello world")


if __name__ == "__main__":
    unittest.main()
