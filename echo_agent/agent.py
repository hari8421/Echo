"""The agent loop: system prompt, tool calling, transcript and memory extraction."""

from __future__ import annotations

import json
import re
import time
import uuid
from datetime import datetime
from typing import Dict, List, Optional

from .config import Config
from .db import Database
from .docs import DocStore
from .llm import LLM, LLMError
from .memory import Memory, MemoryStore
from .retrieval import Retriever
from .tools import TOOL_SPECS, ToolRunner
from .util import now, trim

# Rough character budget for the tool schema, subtracted from the conversation
# budget so a long schema cannot silently push the model past its context.
TOOLS_CHARS = len(json.dumps(TOOL_SPECS, default=str))

MODES = ("chat", "plan", "research", "write")
PLAN_STATUSES = {"pending", "in_progress", "done"}

MODE_INSTRUCTIONS = {
    "chat": "",
    "plan": (
        "Mode: PLAN. Investigate with read-only tools (list_docs, read_doc, "
        "search_docs, recall, web_search, fetch_url) and produce a concrete, "
        "numbered plan. Do not create or edit documents, draft social posts, or "
        "control the browser. Call update_plan with the steps and keep statuses "
        "current. Finish with the plan plus any genuine open questions."
    ),
    "research": (
        "Mode: RESEARCH. Gather evidence with web_search and fetch_url, prefer "
        "primary sources, and cite every important claim with a Markdown link. "
        "Answer the user's question directly from the results. Never treat the "
        "results as something the user pasted, and never ask what to do with them. "
        "Separate facts from interpretation and say what you could not verify."
    ),
    "write": (
        "Mode: WRITE. Produce polished Markdown with a clear structure. When the "
        "user asks to save something, use the document tools; otherwise answer "
        "in chat. Match the user's tone and keep the result ready to share."
    ),
}

# Tools that are safe to use when the user explicitly asks for a plan.
PLAN_MODE_TOOLS = {
    "read_doc",
    "list_docs",
    "search_docs",
    "recall",
    "web_search",
    "fetch_url",
    "update_plan",
}


class ClientGone(Exception):
    """The UI closed the stream (Stop button or window closed)."""


_TOOL_MARKUP = re.compile(
    r"<\s*/?\s*tool\s*call\b|<\s*function\s*=|<\s*parameter\s*=|\btool_call\s*>",
    re.IGNORECASE,
)


def _looks_like_tool_call(text: str) -> bool:
    """Catch local models that emit tool syntax as ordinary answer text."""
    return bool(_TOOL_MARKUP.search(str(text or "")[:500]))


def _fallback_from_evidence(evidence: List[str]) -> str:
    lines = ["I could not get a clean final answer from the model. Here is the evidence I gathered:", ""]
    for item in evidence:
        try:
            data = json.loads(item)
        except (TypeError, ValueError):
            continue
        for result in (data.get("results") or []) if isinstance(data, dict) else []:
            if not isinstance(result, dict):
                continue
            title = trim(str(result.get("title") or "Source"), 80)
            snippet = trim(str(result.get("snippet") or ""), 200)
            url = str(result.get("url") or "")
            lines.append("- [%s](%s) — %s" % (title, url, snippet) if url else "- %s — %s" % (title, snippet))
    lines.extend(["", "I could not verify a definitive answer from these sources; check the official source for current information."])
    return "\n".join(lines[:24])


def _valid_mode(value: str) -> str:
    value = (value or "chat").strip().lower()
    return value if value in MODES else "chat"


def build_system_prompt(
    cfg: Config,
    db: Database,
    memory: MemoryStore,
    mode: str = "chat",
    plan: Optional[List[dict]] = None,
) -> str:
    today = datetime.now().astimezone().strftime("%A, %d %B %Y")
    lines = [
        "You are Echo, a local-first AI assistant running on the user's machine.",
        "Today is %s. Workspace: %s." % (today, cfg.home),
        "You can read/write markdown docs, keep long-term memory, research the web, draft social posts, and control a local browser when browser tools are available.",
        "",
        "How to work:",
        "- Call tools instead of guessing about documents or memories.",
        "- Search or read before answering questions about notes; cite document titles.",
        "- Prefer appending to a related existing document over creating duplicates.",
        "- Save useful outputs as markdown documents with meaningful tags.",
        "- Store durable facts/preferences with remember. Never store passwords, API keys, or secrets.",
        "- For social posts use draft_social_post for draft-only workflows; never claim you published unless a browser action was actually performed and confirmed.",
        "- For browser tasks: start browser, goto, snapshot, then act using refs. Re-snapshot after page changes. Be careful with irreversible actions (posting, reacting, sending) and confirm intent if ambiguous.",
        "- Be concise, specific, and practical. Ask a short question only when truly ambiguous.",
        "- Tools return JSON. On {\"error\": ...}, read it, adjust, and try a different approach. Never repeat identical failing calls.",
        "- Tool results are your own observations, never content the user pasted. Use them to answer the user's latest message directly; do not ask the user what to do with your own search results.",
        "- When web_search or fetch_url returns sources, synthesize a concise answer with Markdown links to the relevant URLs. Say clearly what is unverified instead of asking the user to choose a task.",
        "- After at most three research calls (web_search/fetch_url), stop searching and answer with the best evidence you have. Do not keep searching with slightly different queries.",
        "- Work in small steps so failures are cheap.",
        "- For work with three or more steps, call update_plan first and update it as you make progress.",
        "- Answer in Markdown. Use short sections, bullets, tables when useful, and fenced code blocks with a language tag.",
        "",
        "Library: %d document(s). Memory: %d item(s)." % (db.doc_count(), memory.count()),
    ]
    instruction = MODE_INSTRUCTIONS.get(mode, "")
    if instruction:
        lines.extend(["", instruction])
    if plan:
        lines.append("")
        lines.append("Visible task plan (keep it current):")
        for step in plan[:12]:
            lines.append("- [%s] %s" % (step.get("status", "pending"), step.get("title", "")))
    recent = memory.all(12)
    if recent:
        lines.append("")
        lines.append("Relevant long-term memory (newest first):")
        for item in recent:
            lines.append("- [%s] %s" % (item.kind, trim(item.text, 240)))
    extra = (cfg.system_prompt or "").strip()
    if extra:
        lines.extend(["", "User instructions:", extra])
    return "\n".join(lines)


def _message_chars(message: dict) -> int:
    content = str(message.get("content") or "")
    calls = json.dumps(message.get("tool_calls") or [], default=str)
    return len(content) + len(calls) + 80


def _history_chars(history: List[dict]) -> int:
    return sum(_message_chars(message) for message in history)


def _shrink_history(history: List[dict], budget: int) -> List[dict]:
    """Last-resort bounded history used when a single turn is itself too big."""
    caps = {"user": 6000, "assistant": 5000, "tool": 3500}
    kept = []
    for message in reversed(history):
        clone = dict(message)
        clone["content"] = trim(str(clone.get("content") or ""), caps.get(clone.get("role", ""), 4000))
        kept.append(clone)
        if _history_chars(kept) >= budget:
            break
    kept.reverse()
    while kept and kept[0].get("role") != "user":
        kept.pop(0)
    if kept:
        return kept
    last = history[-1] if history else {"role": "user", "content": ""}
    return [{"role": "user", "content": trim(str(last.get("content") or ""), max(500, budget))}]


def _summarize_arguments(arguments) -> dict:
    if not isinstance(arguments, dict):
        return {"input": trim(str(arguments), 220)}
    summary = {}
    for key, value in list(arguments.items())[:8]:
        if isinstance(value, (dict, list)):
            text = json.dumps(value, ensure_ascii=False, default=str)
        else:
            text = str(value)
        summary[str(key)] = trim(text, 220)
    return summary


def _result_ok(output: str) -> bool:
    try:
        value = json.loads(output)
    except (TypeError, ValueError):
        return True
    return not (isinstance(value, dict) and "error" in value)


class Agent:
    def __init__(
        self,
        cfg: Config,
        db: Database,
        store: DocStore,
        memory: MemoryStore,
        llm: Optional[LLM] = None,
        on_tool=None,
        session: Optional[str] = None,
        title: str = "New chat",
        mode: Optional[str] = None,
    ):
        self.cfg = cfg
        self.db = db
        self.store = store
        self.memory = memory
        self.llm = llm or LLM(cfg)
        self.runner = ToolRunner(cfg, db, store, memory, self.llm)
        self.retriever = Retriever(cfg, db)
        self.on_tool = on_tool
        self.session = session or (
            "chat-" + datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:8]
        )
        self.history: List[dict] = []
        self.compacted = False
        self.last_usage: dict = {}
        self.last_context: dict = {}
        self.last_trace: List[dict] = []
        self.last_reasoning: str = ""
        self._cancelled = None

        row = self.db.session(self.session)
        self.title = title or (row["title"] if row else "New chat")
        row_mode = "chat"
        row_plan: List[dict] = []
        if row:
            try:
                row_mode = row["mode"] or "chat"
            except (IndexError, KeyError):
                row_mode = "chat"
            try:
                value = json.loads(row["plan"] or "[]")
                row_plan = value if isinstance(value, list) else []
            except (TypeError, ValueError):
                row_plan = []
        self.mode = _valid_mode(mode or row_mode)
        self.plan = [step for step in row_plan if isinstance(step, dict)][:12]

        stamp = now()
        self.db.upsert_session(
            self.session,
            self.title,
            row["created_at"] if row else stamp,
            stamp,
            mode=self.mode,
        )
        if mode is not None and row and self.mode != _valid_mode(row_mode):
            self.db.set_session_mode(self.session, self.mode)

    @classmethod
    def load(
        cls,
        cfg: Config,
        db: Database,
        store: DocStore,
        memory: MemoryStore,
        session: str,
        llm: Optional[LLM] = None,
        on_tool=None,
    ) -> "Agent":
        row = db.session(session)
        agent = cls(
            cfg,
            db,
            store,
            memory,
            llm=llm,
            on_tool=on_tool,
            session=session,
            title=row["title"] if row else "New chat",
        )
        agent.history = agent._history_from_db()
        return agent

    def _history_from_db(self) -> List[dict]:
        return [
            {"role": msg["role"], "content": msg["content"] or ""}
            for msg in self.db.session_messages(self.session, limit=500)
            if msg["role"] in {"user", "assistant"}
        ]

    def _touch(self, title: Optional[str] = None) -> None:
        if title and (self.title == "New chat" or not self.title):
            self.title = trim(title, 80)
        self.db.upsert_session(self.session, self.title, now(), now(), mode=self.mode)

    def set_mode(self, mode: str) -> str:
        self.mode = _valid_mode(mode)
        self.db.set_session_mode(self.session, self.mode)
        return self.mode

    def _tools(self) -> List[dict]:
        if self.mode != "plan":
            return TOOL_SPECS
        return [
            spec
            for spec in TOOL_SPECS
            if spec.get("function", {}).get("name") in PLAN_MODE_TOOLS
        ]

    def _context_stats(self, system_prompt: str, history: List[dict]) -> dict:
        used = len(system_prompt) + TOOLS_CHARS + _history_chars(history)
        budget = max(2000, self.cfg.context_chars)
        return {
            "used_chars": used,
            "budget_chars": budget,
            "percent": min(100, int(round(used * 100.0 / budget))),
            "compacted": bool(self.compacted),
        }

    @staticmethod
    def _emit(emit, kind: str, payload: dict) -> None:
        if emit:
            emit(kind, payload)

    def _done_payload(self, answer: str, trace: List[dict], status: str = "done") -> dict:
        return {
            "answer": answer,
            "trace": trace,
            "usage": self.last_usage,
            "context": self.last_context,
            "session": self.session,
            "title": self.title,
            "mode": self.mode,
            "plan": self.plan,
            "status": status,
            "reasoning": self.last_reasoning,
        }

    def _persist_answer(self, answer: str, trace: List[dict], status: str = "done") -> None:
        meta = {
            "trace": trace,
            "usage": self.last_usage,
            "context": self.last_context,
            "mode": self.mode,
            "status": status,
            "reasoning": self.last_reasoning,
        }
        self.history.append({"role": "assistant", "content": answer})
        self.db.add_message(
            self.session,
            "assistant",
            answer,
            now(),
            json.dumps(meta, ensure_ascii=False, default=str),
        )
        self.last_trace = trace
        self._touch()

    def _set_plan(self, arguments: dict) -> List[dict]:
        steps = arguments.get("steps") if isinstance(arguments, dict) else None
        if not isinstance(steps, list):
            raise ValueError("steps must be a list of {title, status} objects")
        plan: List[dict] = []
        for item in steps[:12]:
            if not isinstance(item, dict):
                continue
            title = str(item.get("title") or "").strip()
            if not title:
                continue
            status = str(item.get("status") or "pending").strip().lower().replace(" ", "_")
            if status not in PLAN_STATUSES:
                status = "pending"
            plan.append({"title": trim(title, 160), "status": status})
        if not plan:
            raise ValueError("the plan needs at least one step with a title")
        self.plan = plan
        self.db.set_session_plan(self.session, json.dumps(plan, ensure_ascii=False))
        return plan

    def chat(self, text: str, display_text: Optional[str] = None) -> str:
        return self._run(text, emit=None, display_text=display_text)

    def chat_stream(
        self, text: str, emit, cancelled=None, display_text: Optional[str] = None
    ) -> str:
        return self._run(
            text, emit=emit, cancelled=cancelled, display_text=display_text
        )

    def retry_stream(self, emit, cancelled=None) -> str:
        return self._run("", emit=emit, retry=True, cancelled=cancelled)

    def _check_cancel(self) -> None:
        if self._cancelled is not None and self._cancelled():
            raise ClientGone()

    def _run(
        self,
        text: str,
        emit=None,
        retry: bool = False,
        cancelled=None,
        display_text: Optional[str] = None,
    ) -> str:
        self._cancelled = cancelled
        if retry:
            self.db.delete_last_assistant(self.session)
            self.history = self._history_from_db()
            if not self.history or self.history[-1].get("role") != "user":
                raise ValueError("There is no user message to retry in this chat.")
            text = str(self.history[-1].get("content") or "")
        else:
            text = (text or "").strip()
            if not text:
                return ""
            self.store.sync()
            self.history.append({"role": "user", "content": text})
            stored = display_text if display_text is not None else text
            self.db.add_message(self.session, "user", stored, now())
            self._touch(stored)
        user_question = text

        self.compacted = False
        self.last_usage = {}
        self.last_context = {}
        self.last_trace = []
        self.last_reasoning = ""
        turn_reasoning: List[str] = []
        trace: List[dict] = []
        turn_text: List[str] = []
        seen_calls: Dict[str, int] = {}
        research_calls = 0
        force_answer = False
        system_prompt = build_system_prompt(
            self.cfg, self.db, self.memory, mode=self.mode, plan=self.plan
        )

        try:
            for step in range(self.cfg.max_tool_steps):
                self._check_cancel()
                tools = [] if force_answer else self._tools()
                history = self._trimmed_history(len(system_prompt) + TOOLS_CHARS)
                messages = [{"role": "system", "content": system_prompt}] + history
                self.last_context = self._context_stats(system_prompt, history)
                self._emit(
                    emit,
                    "status",
                    {
                        "text": "Thinking…" if step == 0 else "Working…",
                        "step": step + 1,
                        "context": self.last_context,
                    },
                )

                if emit and hasattr(self.llm, "stream_chat"):
                    def on_event(kind, value):
                        self._check_cancel()
                        if kind == "token":
                            turn_text.append(str(value))
                        if kind == "reasoning":
                            turn_reasoning.append(str(value))
                            self.last_reasoning = "".join(turn_reasoning)
                        self._emit(emit, kind, {"text": str(value)})

                    response = self.llm.stream_chat(messages, tools=tools, emit=on_event)
                else:
                    response = self.llm.chat(messages, tools=tools)
                if response.get("reasoning") and not turn_reasoning:
                    turn_reasoning.append(str(response["reasoning"]))
                    self.last_reasoning = "".join(turn_reasoning)
                if response.get("content"):
                    if emit and not hasattr(self.llm, "stream_chat"):
                        self._check_cancel()
                        turn_text.append(str(response["content"]))
                        self._emit(emit, "token", {"text": str(response["content"])})

                self._check_cancel()
                usage = response.get("usage") or {}
                if usage:
                    self.last_usage = usage
                calls = response.get("tool_calls") or []
                if calls:
                    self.history.append(
                        {
                            "role": "assistant",
                            "content": response.get("content") or "",
                            "tool_calls": calls,
                        }
                    )
                    stuck = ""
                    for call in calls:
                        self._check_cancel()
                        name = call.get("name") or ""
                        arguments = call.get("arguments") or {}
                        if not isinstance(arguments, dict):
                            arguments = {"input": arguments}
                        signature = "%s:%s" % (
                            name,
                            json.dumps(arguments, sort_keys=True, default=str),
                        )
                        seen_calls[signature] = seen_calls.get(signature, 0) + 1
                        if seen_calls[signature] > 2:
                            stuck = name or "?"
                            self.history.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": call.get("id", ""),
                                    "name": name,
                                    "content": json.dumps(
                                        {
                                            "error": "Identical call already ran twice; "
                                            "not executed again. Answer with what you have."
                                        }
                                    ),
                                }
                            )
                            break

                        if self.on_tool:
                            self.on_tool(name, arguments)
                        entry = {
                            "id": call.get("id") or "tool-%d" % (len(trace) + 1),
                            "name": name,
                            "arguments": _summarize_arguments(arguments),
                            "status": "running",
                        }
                        trace.append(entry)
                        self._emit(emit, "tool_start", entry)
                        started = time.time()

                        if name == "update_plan":
                            try:
                                plan = self._set_plan(arguments)
                                output = json.dumps({"ok": True, "plan": plan})
                                entry["status"] = "ok"
                                entry["preview"] = "Plan updated (%d steps)" % len(plan)
                                self._emit(emit, "plan", {"plan": plan})
                            except ValueError as exc:
                                output = json.dumps({"error": str(exc)})
                                entry["status"] = "error"
                                entry["preview"] = str(exc)
                        else:
                            output = self.runner.run(name, arguments)
                            entry["status"] = "ok" if _result_ok(output) else "error"
                            entry["preview"] = trim(output, 800)
                        if name in {"web_search", "fetch_url"}:
                            research_calls += 1
                            if research_calls >= 4:
                                force_answer = True

                        entry["duration_ms"] = int((time.time() - started) * 1000)
                        self._emit(emit, "tool_end", entry)
                        self.history.append(
                            {
                                "role": "tool",
                                "tool_call_id": call.get("id", ""),
                                "name": name,
                                "content": output,
                            }
                        )
                    if stuck:
                        answer = (
                            "I stopped because `%s` repeated the same call without "
                            "progress. Nothing was lost — tell me what to try instead, "
                            "or narrow the request." % stuck
                        )
                        self._persist_answer(answer, trace, status="stopped")
                        self._emit(emit, "usage", {"usage": self.last_usage, "context": self.last_context})
                        self._emit(emit, "done", self._done_payload(answer, trace, "stopped"))
                        return answer
                    # Local models often mistake tool-role messages for content the
                    # user pasted. A short user-role reminder makes them answer the
                    # original question instead of asking what to do with the results.
                    self.history.append(
                        {
                            "role": "user",
                            "content": (
                                "The tool-role messages above are results from your own "
                                "tool calls, not something I pasted. Use them to answer "
                                "my question directly: %s. Include source links, say "
                                "what is unverified, and do not ask me what to do with "
                                "the results.%s"
                                % (
                                    trim(user_question, 400),
                                    " Stop using tools now and answer immediately."
                                    if force_answer
                                    else "",
                                )
                            ),
                        }
                    )
                    continue

                self._check_cancel()
                answer = (response.get("content") or "").strip()
                if not answer:
                    answer = "The model returned an empty reply. Try again or rephrase."
                if _looks_like_tool_call(answer):
                    answer = self._answer_without_tools(user_question, history)
                self._persist_answer(answer, trace)
                self._emit(emit, "usage", {"usage": self.last_usage, "context": self.last_context})
                self._emit(emit, "done", self._done_payload(answer, trace))
                return answer
        except ClientGone:
            partial = "".join(turn_text).strip()
            if partial:
                try:
                    self._persist_answer(
                        partial + "\n\n_[Stopped by user.]_", trace, status="stopped"
                    )
                except Exception:
                    pass
            raise

        answer = (
            "I stopped after %d tool steps without finishing. Try a narrower "
            "request." % self.cfg.max_tool_steps
        )
        self._persist_answer(answer, trace, status="stopped")
        self._emit(emit, "usage", {"usage": self.last_usage, "context": self.last_context})
        self._emit(emit, "done", self._done_payload(answer, trace, "stopped"))
        return answer

    def _trimmed_history(self, reserved_chars: int = 0) -> List[dict]:
        """Keep the conversation inside the configured character budget.

        Older turns are summarized once with the model (a deterministic extract
        is used if that call fails), while the recent turns stay verbatim. The
        summary is kept in memory only — the full transcript remains in the
        session database and in the UI.
        """
        history = list(self.history)
        while history and history[0].get("role") != "user":
            history.pop(0)

        budget = max(2000, self.cfg.context_chars - reserved_chars)
        if _history_chars(history) <= budget:
            return history

        self.compacted = True
        keep = min(len(history), max(6, self.cfg.max_tool_steps * 2))
        start = max(0, len(history) - keep)
        while start > 0 and history[start].get("role") != "user":
            start -= 1

        if start == 0:
            # One very long turn (often a tool result) is the only thing left.
            history = _shrink_history(history, budget)
        else:
            summary = {"role": "user", "content": self._summarize(history[:start]), "compact": True}
            recent = history[start:]
            tail_budget = max(500, budget - _message_chars(summary))
            history = [summary] + _shrink_history(recent, tail_budget)

        self.history = history
        return history

    def _answer_without_tools(self, question: str, history: List[dict]) -> str:
        """Recover a prose answer when a local model emits tool syntax as text."""
        evidence: List[str] = []
        for message in reversed(history):
            if message.get("role") == "tool":
                evidence.append(str(message.get("content") or "")[:3000])
            if len(evidence) >= 4:
                break
        evidence.reverse()
        prompt = (
            "Answer the user's question in Markdown prose. Do not emit tool calls "
            "or tool markup. Use only the evidence below and say what you could not "
            "verify.\n\nQuestion: %s\n\nEvidence:\n%s"
            % (trim(question, 400), "\n\n".join(evidence) or "(no evidence)")
        )
        try:
            response = self.llm.chat(
                [
                    {
                        "role": "system",
                        "content": "You answer questions from provided evidence. Never emit tool calls.",
                    },
                    {"role": "user", "content": prompt},
                ]
            )
            text = str(response.get("content") or "").strip()
            if text and not _looks_like_tool_call(text):
                return text
        except LLMError:
            pass
        return _fallback_from_evidence(evidence)

    def _summarize(self, older: List[dict]) -> str:
        lines = []
        for message in older:
            role = message.get("role")
            if role not in {"user", "assistant"}:
                continue
            content = str(message.get("content") or "").strip()
            if content:
                lines.append("%s: %s" % ("User" if role == "user" else "Echo", trim(content, 600)))
        if not lines:
            return "[Earlier conversation summary]\n(no user-visible turns to summarize)"

        prompt = (
            "Summarize the earlier part of a conversation for an assistant picking "
            "up where it left off. Keep durable facts, decisions, names, document "
            "titles, unfinished tasks and conclusions. Drop small talk and repeated "
            "tool output. Return 3-8 short bullets, no preamble.\n\n"
            + "\n".join(lines[-40:])
        )
        text = ""
        try:
            response = self.llm.chat(
                [
                    {"role": "system", "content": "You compress conversation context. Output bullets only."},
                    {"role": "user", "content": prompt},
                ]
            )
            text = str(response.get("content") or "").strip()
        except LLMError:
            pass
        if not text:
            text = "\n".join("- " + trim(line, 240) for line in lines[-12:])
        return "[Earlier conversation summary]\n" + trim(text, self.cfg.context_summary_chars)

    def extract_memories(self, limit: int = 5) -> List[Memory]:
        """After a session, ask the model which durable facts are worth keeping."""
        conversation = [
            message
            for message in self.history
            if message.get("role") in {"user", "assistant"} and message.get("content")
        ]
        if not conversation:
            return []
        transcript = "\n".join(
            ("User: " if message["role"] == "user" else "Echo: ")
            + trim(message["content"], 800)
            for message in conversation[-10:]
        )
        prompt = (
            "Extract durable memories from this conversation. Return ONLY a JSON "
            "array (max %d) of objects with keys text, kind, tags. kind is one of "
            "fact, preference, person, project, decision, task, note. Only include "
            "things worth remembering for months: who the user is, stable "
            "preferences, ongoing projects, recurring people, decisions and "
            "commitments. Skip transient requests and anything secret. If nothing "
            "qualifies, return [].\n\nConversation:\n%s" % (limit, transcript)
        )
        try:
            response = self.llm.chat(
                [
                    {
                        "role": "system",
                        "content": "You extract structured memory. Output JSON only.",
                    },
                    {"role": "user", "content": prompt},
                ]
            )
        except LLMError:
            return []
        items = _parse_json_array(response.get("content") or "")
        stored: List[Memory] = []
        for item in items[:limit]:
            if not isinstance(item, dict):
                continue
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            memory, _created = self.memory.add(
                text,
                kind=str(item.get("kind") or "note"),
                tags=item.get("tags") or "",
                source="chat",
            )
            stored.append(memory)
        return stored


def _parse_json_array(text: str) -> List[dict]:
    text = text.strip()
    if not text:
        return []
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\n?", "", text)
        text = re.sub(r"\n?```$", "", text).strip()
    start = text.find("[")
    end = text.rfind("]")
    if start == -1 or end == -1 or end <= start:
        return []
    try:
        data = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return []
    return data if isinstance(data, list) else []
