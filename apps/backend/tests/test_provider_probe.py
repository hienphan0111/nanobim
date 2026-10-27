"""HttpxProviderProbe against httpx.MockTransport only; no real network."""

import asyncio
import gzip
import json
import ssl
import threading
import time
from collections.abc import AsyncIterator

import httpx
import pytest

from nanobim_backend.app.ports import SYNTHETIC_PROMPT, ProbeOutcome
from nanobim_backend.infra.provider_probe import HttpxProviderProbe

KEY = "sk-secret-key-123"


def probe_with(
    handler: httpx.MockTransport | object,
    kind: str = "openai",
    base: str | None = None,
    timeout_s: float = 10.0,
) -> tuple[ProbeOutcome, list[httpx.Request]]:
    calls: list[httpx.Request] = []

    def wrapped(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        assert callable(handler)
        response = handler(request)
        assert isinstance(response, httpx.Response)
        return response

    probe = HttpxProviderProbe(httpx.MockTransport(wrapped), timeout_s=timeout_s)
    return probe.probe(kind, base, "m-1", KEY), calls


def ok(_: httpx.Request) -> httpx.Response:
    return httpx.Response(200, json={"x": 1})


@pytest.mark.parametrize(
    ("kind", "base", "url", "header", "limit_key"),
    [
        (
            "anthropic",
            None,
            "https://api.anthropic.com/v1/messages",
            ("x-api-key", KEY),
            "max_tokens",
        ),
        (
            "anthropic",
            "https://gw.example.com/",
            "https://gw.example.com/v1/messages",
            ("x-api-key", KEY),
            "max_tokens",
        ),
        (
            "openai",
            None,
            "https://api.openai.com/v1/chat/completions",
            ("authorization", f"Bearer {KEY}"),
            "max_completion_tokens",
        ),
        (
            "openai",
            "https://gw.example.com/v1",
            "https://gw.example.com/v1/chat/completions",
            ("authorization", f"Bearer {KEY}"),
            "max_completion_tokens",
        ),
        (
            "openai_compatible",
            "https://llm.example.com/v1/",
            "https://llm.example.com/v1/chat/completions",
            ("authorization", f"Bearer {KEY}"),
            "max_tokens",
        ),
    ],
)
def test_request_shape(
    kind: str, base: str | None, url: str, header: tuple[str, str], limit_key: str
) -> None:
    outcome, calls = probe_with(ok, kind, base)
    assert outcome == ProbeOutcome("READY")
    assert len(calls) == 1
    request = calls[0]
    assert request.method == "POST"
    assert str(request.url) == url
    assert request.headers[header[0]] == header[1]
    if kind == "anthropic":
        assert request.headers["anthropic-version"] == "2023-06-01"
    assert json.loads(request.content) == {
        "model": "m-1",
        limit_key: 16,
        "messages": [{"role": "user", "content": SYNTHETIC_PROMPT}],
    }


def test_unknown_kind_raises_without_key() -> None:
    with pytest.raises(ValueError) as info:
        HttpxProviderProbe(httpx.MockTransport(ok)).probe("nope", None, "m", KEY)
    assert KEY not in str(info.value)


@pytest.mark.parametrize(
    ("status", "code", "retryable", "http_status"),
    [
        (401, "PROVIDER_AUTH_FAILED", False, None),
        (403, "PROVIDER_AUTH_FAILED", False, None),
        (404, "PROVIDER_MODEL_NOT_FOUND", False, None),
        (429, "PROVIDER_RATE_LIMITED", True, None),
        (301, "PROVIDER_REJECTED", False, 301),
        (400, "PROVIDER_REJECTED", False, 400),
        (418, "PROVIDER_REJECTED", False, 418),
        (500, "PROVIDER_UNREACHABLE", True, None),
        (503, "PROVIDER_UNREACHABLE", True, None),
    ],
)
def test_status_mapping(status: int, code: str, retryable: bool, http_status: int | None) -> None:
    def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(
            status, headers={"Location": "https://other.example.com/"}, text="provider text"
        )

    outcome, calls = probe_with(handler)
    assert outcome == ProbeOutcome("FAILED", code, retryable, http_status)
    assert len(calls) == 1
    assert KEY not in repr(outcome)
    assert "provider text" not in repr(outcome)


@pytest.mark.parametrize("status", [200, 204])
def test_success_statuses(status: int) -> None:
    outcome, _ = probe_with(lambda _: httpx.Response(status))
    assert outcome == ProbeOutcome("READY")
    assert KEY not in repr(outcome)


@pytest.mark.parametrize(
    "error",
    [
        httpx.ConnectTimeout("t https://x"),
        httpx.ReadTimeout("t"),
        httpx.ConnectError("c"),
        httpx.ConnectError(str(ssl.SSLError("CERTIFICATE_VERIFY_FAILED"))),
        RuntimeError("boom https://x?key=" + KEY),
    ],
)
def test_transport_errors_are_unreachable(error: Exception) -> None:
    def handler(_: httpx.Request) -> httpx.Response:
        raise error

    outcome, _ = probe_with(handler)
    assert outcome == ProbeOutcome("FAILED", "PROVIDER_UNREACHABLE", True)
    assert KEY not in repr(outcome)


@pytest.mark.parametrize(
    ("kind", "base"),
    [
        ("openai_compatible", "http://llm.example.com/v1"),
        ("openai", "https://169.254.169.254/latest"),
        ("openai_compatible", "https://[fe80::1]/v1"),
    ],
)
def test_refused_before_connecting(kind: str, base: str) -> None:
    outcome, calls = probe_with(ok, kind, base)
    assert outcome == ProbeOutcome("FAILED", "PROVIDER_UNREACHABLE", True)
    assert calls == []


class CountingStream(httpx.AsyncByteStream):
    def __init__(self, chunks: list[bytes], stall: bool = False) -> None:
        self.chunks = chunks
        self.stall = stall
        self.yielded = 0
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        if self.stall:
            await asyncio.Event().wait()
        for chunk in self.chunks:
            self.yielded += len(chunk)
            yield chunk

    async def aclose(self) -> None:
        self.closed = True


def test_oversized_body_is_never_read() -> None:
    stream = CountingStream([b"x" * (10 * 1024 * 1024)])
    outcome, _ = probe_with(lambda _: httpx.Response(429, stream=stream))
    assert outcome.error_code == "PROVIDER_RATE_LIMITED"
    assert stream.yielded == 0
    assert stream.closed


def test_compressed_body_is_never_read() -> None:
    stream = CountingStream([gzip.compress(b"x" * 1024)])
    outcome, _ = probe_with(
        lambda _: httpx.Response(200, headers={"Content-Encoding": "gzip"}, stream=stream)
    )
    assert outcome == ProbeOutcome("READY")
    assert stream.yielded == 0
    assert stream.closed


def test_stalled_body_is_never_awaited() -> None:
    stream = CountingStream([b"x"], stall=True)
    start = time.monotonic()
    outcome, _ = probe_with(lambda _: httpx.Response(200, stream=stream), timeout_s=5)
    assert time.monotonic() - start < 2
    assert outcome == ProbeOutcome("READY")
    assert stream.yielded == 0
    assert stream.closed


def test_overall_deadline_cancels_stalled_request() -> None:
    state: dict[str, object] = {"cancelled": False}

    async def stall(_: httpx.Request) -> httpx.Response:
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            state["cancelled"] = True
            raise
        return httpx.Response(200)

    threads_before = threading.active_count()
    start = time.monotonic()
    probe = HttpxProviderProbe(httpx.MockTransport(stall), timeout_s=0.2)
    outcome = probe.probe("openai", None, "m-1", KEY)
    assert time.monotonic() - start < 1.0
    assert outcome == ProbeOutcome("FAILED", "PROVIDER_UNREACHABLE", True)
    assert state["cancelled"] is True
    assert threading.active_count() == threads_before


@pytest.mark.parametrize(
    "base",
    [None, "http://llm.example.com/v1", "https://169.254.169.254", "https://[fe80::1]"],
)
def test_running_loop_is_refused_without_key(base: str | None) -> None:
    probe = HttpxProviderProbe(httpx.MockTransport(ok))

    async def call() -> None:
        probe.probe("openai", base, "m-1", KEY)

    with pytest.raises(RuntimeError) as info:
        asyncio.run(call())
    assert KEY not in str(info.value)
