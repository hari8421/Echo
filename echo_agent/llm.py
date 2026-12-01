"""Provider-neutral chat client with tool-call normalization.

Network failures are classified as transient (worth retrying) or permanent, and
transient ones are retried with exponential backoff so a sleeping laptop or a
briefly busy model server does not lose a conversation.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
import uuid
from typing import List, Optional

from .config import Config

TIMEOUT = 300
TRANSIENT_STATUS = {408, 409, 425, 429, 500, 502, 503, 504}


class LLMError(Exception):
    """A model call failed. ``transient`` marks failures worth retrying."""

    def __init__(self, message: str, transient: bool = False):
        super().__init__(message)
        self.transient = transient


def _post(url: str, payload: dict, headers: Optional[dict] = None, retries: int = 0, delay: float = 1.0) -> dict:
    return _with_retries(
        lambda: _post_once(url, payload, headers), retries, delay
    )


def _get(url: str, headers: Optional[dict] = None, retries: int = 0, delay: float = 1.0) -> dict:
    return _with_retries(lambda: _get_once(url, headers), retries, delay)


def _with_retries(call, retries: int, delay: float):
    attempt = 0
    while True:
        try:
            return call()
        except LLMError as exc:
            if not exc.transient or attempt >= max(0, retries):
                raise
            attempt += 1
            time.sleep(max(0.0, delay) * (2 ** (attempt - 1)))


def _usage(value) -> dict:
    """Normalise token accounting from OpenAI and Ollama responses."""
    value = value if isinstance(value, dict) else {}
    prompt = value.get("prompt_tokens") or value.get("prompt_eval_count") or 0
    completion = value.get("completion_tokens") or value.get("eval_count") or 0
    try:
        prompt = int(prompt)
    except (TypeError, ValueError):
        prompt = 0
    try:
        completion = int(completion)
    except (TypeError, ValueError):
        completion = 0
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": int(value.get("total_tokens") or prompt + completion),
    }


def _arguments(raw) -> dict:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return {}
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            return {"input": text}
        return value if isinstance(value, dict) else {"input": value}
    return {}


def _post_once(url: str, payload: dict, headers: Optional[dict] = None) -> dict:
    data = json.dumps(payload).encode("utf-8")
    request_headers = {"Content-Type": "application/json"}
    if headers:
        request_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=request_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:600]
        raise LLMError(
            "HTTP %s from %s: %s" % (exc.code, url, detail),
            transient=exc.code in TRANSIENT_STATUS,
        ) from exc
    except urllib.error.URLError as exc:
        raise LLMError(_connection_hint(url, exc.reason), transient=True) from exc
    except TimeoutError as exc:
        raise LLMError(
            "Request to %s timed out. Try a smaller model or a shorter task." % url,
            transient=True,
        ) from exc
    except json.JSONDecodeError as exc:
        raise LLMError("The model server returned a non-JSON response.") from exc


def _get_once(url: str, headers: Optional[dict] = None) -> dict:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        raise LLMError(
            "HTTP %s from %s: %s" % (exc.code, url, detail),
            transient=exc.code in TRANSIENT_STATUS,
        ) from exc
    except urllib.error.URLError as exc:
        raise LLMError(_connection_hint(url, exc.reason), transient=True) from exc
    except TimeoutError as exc:
        raise LLMError("Request to %s timed out." % url, transient=True) from exc
    except json.JSONDecodeError as exc:
        raise LLMError("The model server returned a non-JSON response.") from exc


def _stream_open(url: str, payload: dict, headers: Optional[dict] = None):
    data = json.dumps(payload).encode("utf-8")
    request_headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
    if headers:
        request_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=request_headers, method="POST")
    try:
        return urllib.request.urlopen(req, timeout=TIMEOUT)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:600]
        raise LLMError(
            "HTTP %s from %s: %s" % (exc.code, url, detail),
            transient=exc.code in TRANSIENT_STATUS,
        ) from exc
    except urllib.error.URLError as exc:
        raise LLMError(_connection_hint(url, exc.reason), transient=True) from exc
    except TimeoutError as exc:
        raise LLMError(
            "Request to %s timed out. Try a smaller model or a shorter task." % url,
            transient=True,
        ) from exc


def _is_stream(response) -> bool:
    content_type = (response.headers.get("Content-Type") or "").lower()
    return "event-stream" in content_type or "ndjson" in content_type


def _connection_hint(url: str, reason) -> str:
    if "11434" in url or "localhost" in url or "127.0.0.1" in url:
        return (
            "Cannot reach the local model server at %s (%s).\n"
            "Start Ollama with `ollama serve`, then `ollama pull llama3.2` "
            "(or set ECHO_MODEL to a model you already have)." % (url, reason)
        )
    return "Cannot reach %s (%s). Check ECHO_BASE_URL, your network and ECHO_API_KEY." % (url, reason)


class LLM:
    def __init__(self, cfg: Config):
        self.cfg = cfg

    def chat(self, messages: List[dict], tools: Optional[List[dict]] = None) -> dict:
        retries = max(0, self.cfg.llm_retries)
        delay = self.cfg.llm_retry_delay
        if self.cfg.provider == "ollama":
            return self._ollama_chat(messages, tools, retries, delay)
        return self._openai_chat(messages, tools, retries, delay)

    def stream_chat(
        self,
        messages: List[dict],
        tools: Optional[List[dict]] = None,
        emit=None,
    ) -> dict:
        """Stream a reply, calling ``emit('token', text)`` as text arrives.

        Servers that do not support streaming transparently fall back to a
        normal request, so a local endpoint can never break the UI.
        """
        retries = max(0, self.cfg.llm_retries)
        delay = self.cfg.llm_retry_delay
        if self.cfg.provider == "ollama":
            return self._ollama_stream(messages, tools, retries, delay, emit)
        return self._openai_stream(messages, tools, retries, delay, emit)

    # -- Ollama ------------------------------------------------------------
    def _ollama_chat(self, messages, tools, retries: int, delay: float) -> dict:
        payload = {
            "model": self.cfg.model,
            "messages": [self._to_ollama(message) for message in messages],
            "stream": False,
            "options": {"temperature": self.cfg.temperature},
        }
        if tools:
            payload["tools"] = tools
        data = _post(self.cfg.base_url + "/api/chat", payload, retries=retries, delay=delay)
        return self._ollama_response(data)

    def _ollama_stream(self, messages, tools, retries: int, delay: float, emit) -> dict:
        payload = {
            "model": self.cfg.model,
            "messages": [self._to_ollama(message) for message in messages],
            "stream": True,
            "options": {"temperature": self.cfg.temperature},
        }
        if tools:
            payload["tools"] = tools
        emitted = False

        def token(text):
            nonlocal emitted
            if text:
                emitted = True
                if emit:
                    emit("token", text)

        attempt = 0
        while True:
            try:
                return self._ollama_stream_once(payload, token, emit)
            except LLMError as exc:
                if exc.transient and not emitted and attempt < retries:
                    attempt += 1
                    time.sleep(max(0.0, delay) * (2 ** (attempt - 1)))
                    continue
                if not emitted:
                    response = self._ollama_chat(messages, tools, 0, 0)
                    if response.get("content") and emit:
                        emit("token", response["content"])
                    return response
                raise

    def _ollama_stream_once(self, payload, token, emit) -> dict:
        content = []
        reasoning = []
        calls = []
        seen = set()
        usage = {}
        url = self.cfg.base_url + "/api/chat"
        with _stream_open(url, payload) as response:
            if not _is_stream(response):
                data = json.loads(response.read().decode("utf-8", errors="replace"))
                return self._ollama_response(data, emit)
            for raw in response:
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    chunk = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if chunk.get("error"):
                    raise LLMError(str(chunk["error"]))
                message = chunk.get("message") or {}
                text = message.get("content") or ""
                if text:
                    content.append(text)
                    token(text)
                thought = message.get("thinking") or message.get("reasoning")
                if thought:
                    reasoning.append(str(thought))
                    if emit:
                        emit("reasoning", str(thought))
                for index, call in enumerate(message.get("tool_calls") or []):
                    function = call.get("function") or {}
                    name = function.get("name") or ""
                    arguments = function.get("arguments") or {}
                    signature = "%s:%s" % (name, json.dumps(arguments, sort_keys=True, default=str))
                    if not name or signature in seen:
                        continue
                    seen.add(signature)
                    calls.append(
                        {
                            "id": call.get("id") or "call_%s_%d" % (uuid.uuid4().hex[:6], index),
                            "name": name,
                            "arguments": _arguments(arguments),
                        }
                    )
                if chunk.get("done"):
                    usage = _usage(chunk)
                    break
        return {
            "content": "".join(content),
            "tool_calls": calls,
            "usage": usage,
            "reasoning": "".join(reasoning),
        }

    def _ollama_response(self, data: dict, emit=None) -> dict:
        message = data.get("message") or {}
        content = message.get("content") or ""
        if content and emit:
            emit("token", content)
        reasoning = message.get("thinking") or message.get("reasoning") or ""
        if reasoning and emit:
            emit("reasoning", str(reasoning))
        calls = []
        for index, call in enumerate(message.get("tool_calls") or []):
            function = call.get("function") or {}
            calls.append(
                {
                    "id": call.get("id") or "call_%s_%d" % (uuid.uuid4().hex[:6], index),
                    "name": function.get("name") or "",
                    "arguments": _arguments(function.get("arguments")),
                }
            )
        return {
            "content": content,
            "tool_calls": calls,
            "usage": _usage(data),
            "reasoning": str(reasoning),
        }

    def _to_ollama(self, message: dict) -> dict:
        role = message.get("role", "user")
        content = message.get("content") or ""
        if role == "assistant" and message.get("tool_calls"):
            return {
                "role": "assistant",
                "content": content,
                "tool_calls": [
                    {
                        "function": {
                            "name": call["name"],
                            "arguments": call.get("arguments") or {},
                        }
                    }
                    for call in message["tool_calls"]
                ],
            }
        if role == "tool":
            return {
                "role": "tool",
                "content": content,
                "tool_name": message.get("name", ""),
            }
        return {"role": role, "content": content}

    # -- OpenAI-compatible -------------------------------------------------
    def _openai_chat(self, messages, tools, retries: int, delay: float) -> dict:
        payload = {
            "model": self.cfg.model,
            "messages": [self._to_openai(message) for message in messages],
            "temperature": self.cfg.temperature,
        }
        if tools:
            payload["tools"] = tools
        data = _post(
            self.cfg.base_url + "/chat/completions",
            payload,
            self._headers(),
            retries=retries,
            delay=delay,
        )
        return self._openai_response(data)

    def _openai_stream(self, messages, tools, retries: int, delay: float, emit) -> dict:
        payload = {
            "model": self.cfg.model,
            "messages": [self._to_openai(message) for message in messages],
            "temperature": self.cfg.temperature,
            "stream": True,
            # LM Studio and other OpenAI-compatible servers only send token
            # accounting in the final SSE chunk when this is requested.
            "stream_options": {"include_usage": True},
        }
        if tools:
            payload["tools"] = tools
        headers = self._headers()
        emitted = False

        def token(text):
            nonlocal emitted
            if text:
                emitted = True
                if emit:
                    emit("token", text)

        attempt = 0
        while True:
            try:
                return self._openai_stream_once(payload, headers, token, emit)
            except LLMError as exc:
                if exc.transient and not emitted and attempt < retries:
                    attempt += 1
                    time.sleep(max(0.0, delay) * (2 ** (attempt - 1)))
                    continue
                if not emitted:
                    # Some local servers reject ``stream``. Retry once without it.
                    response = self._openai_chat(messages, tools, 0, 0)
                    if response.get("content") and emit:
                        emit("token", response["content"])
                    return response
                raise

    def _openai_stream_once(self, payload, headers, token, emit) -> dict:
        url = self.cfg.base_url + "/chat/completions"
        content = []
        reasoning = []
        calls = {}
        usage = {}
        with _stream_open(url, payload, headers) as response:
            if not _is_stream(response):
                data = json.loads(response.read().decode("utf-8", errors="replace"))
                return self._openai_response(data, emit)
            while True:
                raw = response.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line or line.startswith(":"):
                    continue
                if not line.startswith("data:"):
                    continue
                value = line[5:].strip()
                if value == "[DONE]":
                    break
                try:
                    chunk = json.loads(value)
                except json.JSONDecodeError:
                    continue
                if chunk.get("error"):
                    message = chunk["error"]
                    if isinstance(message, dict):
                        message = message.get("message") or json.dumps(message)
                    raise LLMError(str(message))
                if chunk.get("usage"):
                    usage = _usage(chunk.get("usage"))
                choices = chunk.get("choices") or []
                if not choices:
                    continue
                delta = choices[0].get("delta") or {}
                text = delta.get("content")
                if isinstance(text, list):
                    text = "".join(
                        str(part.get("text") or "")
                        for part in text
                        if isinstance(part, dict)
                    )
                if text:
                    content.append(str(text))
                    token(str(text))
                thought = delta.get("reasoning_content") or delta.get("reasoning")
                if thought:
                    reasoning.append(str(thought))
                    if emit:
                        emit("reasoning", str(thought))
                for call in delta.get("tool_calls") or []:
                    index = call.get("index")
                    if index is None:
                        index = len(calls)
                    entry = calls.setdefault(
                        index, {"id": "", "name": "", "arguments": ""}
                    )
                    if call.get("id"):
                        entry["id"] = call["id"]
                    function = call.get("function") or {}
                    if function.get("name"):
                        entry["name"] += str(function["name"])
                    if function.get("arguments"):
                        entry["arguments"] += str(function["arguments"])
        tool_calls = []
        for index in sorted(calls):
            entry = calls[index]
            if not entry["name"]:
                continue
            tool_calls.append(
                {
                    "id": entry["id"] or "call_" + uuid.uuid4().hex[:8],
                    "name": entry["name"],
                    "arguments": _arguments(entry["arguments"]),
                }
            )
        return {
            "content": "".join(content),
            "tool_calls": tool_calls,
            "usage": usage,
            "reasoning": "".join(reasoning),
        }

    def _openai_response(self, data: dict, emit=None) -> dict:
        try:
            message = data["choices"][0]["message"]
        except (KeyError, IndexError) as exc:
            raise LLMError("Unexpected response from the model server: %r" % data) from exc
        content = message.get("content") or ""
        if content and emit:
            emit("token", content)
        reasoning = message.get("reasoning_content") or message.get("reasoning") or ""
        if reasoning and emit:
            emit("reasoning", str(reasoning))
        calls = []
        for call in message.get("tool_calls") or []:
            function = call.get("function") or {}
            calls.append(
                {
                    "id": call.get("id") or "call_" + uuid.uuid4().hex[:8],
                    "name": function.get("name") or "",
                    "arguments": _arguments(function.get("arguments")),
                }
            )
        return {
            "content": content,
            "tool_calls": calls,
            "usage": _usage(data.get("usage")),
            "reasoning": str(reasoning),
        }

    def _headers(self) -> dict:
        headers = {}
        if self.cfg.api_key:
            headers["Authorization"] = "Bearer " + self.cfg.api_key
        return headers

    def _to_openai(self, message: dict) -> dict:
        role = message.get("role", "user")
        content = message.get("content") or ""
        if role == "assistant" and message.get("tool_calls"):
            return {
                "role": "assistant",
                "content": content,
                "tool_calls": [
                    {
                        "id": call["id"],
                        "type": "function",
                        "function": {
                            "name": call["name"],
                            "arguments": json.dumps(call.get("arguments") or {}),
                        },
                    }
                    for call in message["tool_calls"]
                ],
            }
        if role == "tool":
            return {
                "role": "tool",
                "tool_call_id": message.get("tool_call_id", ""),
                "content": content,
            }
        return {"role": role, "content": content}

    # -- diagnostics -------------------------------------------------------
    def ping(self) -> dict:
        if self.cfg.provider == "ollama":
            data = _get(self.cfg.base_url + "/api/tags")
            raw = data.get("models") if isinstance(data, dict) else None
            models = (
                [model.get("name", "") for model in raw if isinstance(model, dict)]
                if isinstance(raw, list)
                else []
            )
            present = (
                any(
                    name == self.cfg.model or name.startswith(self.cfg.model + ":")
                    for name in models
                )
                if isinstance(raw, list)
                else True
            )
            return {
                "ok": True,
                "models": models,
                "model_present": present,
            }
        headers = {}
        if self.cfg.api_key:
            headers["Authorization"] = "Bearer " + self.cfg.api_key
        data = _get(self.cfg.base_url + "/models", headers)
        raw = data.get("data") if isinstance(data, dict) else None
        models = []
        if isinstance(raw, list):
            for item in raw:
                if isinstance(item, dict):
                    name = item.get("id") or item.get("name") or ""
                    if name and str(name) not in models:
                        models.append(str(name))
        return {
            "ok": True,
            "models": models,
            "model_present": (self.cfg.model in models) if isinstance(raw, list) else True,
        }
