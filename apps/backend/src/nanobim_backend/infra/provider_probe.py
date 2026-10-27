"""httpx adapter for ``ProviderProbe``: one synthetic request, status code only (DEC2-08)."""

from __future__ import annotations

import ipaddress
import threading
from urllib.parse import urlsplit

import httpx

from nanobim_backend.app.ports import SYNTHETIC_PROMPT, ProbeOutcome

MAX_READ_BYTES = 64 * 1024
_LINK_LOCAL_V4 = ipaddress.ip_network("169.254.0.0/16")
_LINK_LOCAL_V6 = ipaddress.ip_network("fe80::/10")

_DEFAULT_BASE = {
    "anthropic": "https://api.anthropic.com",
    "openai": "https://api.openai.com/v1",
}
_KINDS = ("anthropic", "openai", "openai_compatible")


def _failed(code: str, retryable: bool, http_status: int | None = None) -> ProbeOutcome:
    return ProbeOutcome("FAILED", code, retryable, http_status)


def map_status(status: int) -> ProbeOutcome:
    if 200 <= status < 300:
        return ProbeOutcome("READY")
    if status in (401, 403):
        return _failed("PROVIDER_AUTH_FAILED", False)
    if status == 404:
        return _failed("PROVIDER_MODEL_NOT_FOUND", False)
    if status == 429:
        return _failed("PROVIDER_RATE_LIMITED", True)
    if status >= 500:
        return _failed("PROVIDER_UNREACHABLE", True)
    return _failed("PROVIDER_REJECTED", False, status)


def _egress_allowed(url: str) -> bool:
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return False
    if parts.scheme != "https" or not host:
        return False
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return True
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if isinstance(ip, ipaddress.IPv4Address):
        return ip not in _LINK_LOCAL_V4
    return ip not in _LINK_LOCAL_V6


class HttpxProviderProbe:
    def __init__(
        self, transport: httpx.BaseTransport | None = None, timeout_s: float = 10.0
    ) -> None:
        self._transport = transport
        self._timeout_s = timeout_s

    def probe(
        self, provider_kind: str, base_url: str | None, model: str, api_key: str
    ) -> ProbeOutcome:
        if provider_kind not in _KINDS:
            raise ValueError("unknown provider kind")
        base = (base_url or _DEFAULT_BASE.get(provider_kind, "")).removesuffix("/")
        if provider_kind == "anthropic":
            url = f"{base}/v1/messages"
            headers = {"x-api-key": api_key, "anthropic-version": "2023-06-01"}
            body: dict[str, object] = {"model": model, "max_tokens": 16}
        else:
            url = f"{base}/chat/completions"
            headers = {"Authorization": f"Bearer {api_key}"}
            limit = "max_completion_tokens" if provider_kind == "openai" else "max_tokens"
            body = {"model": model, limit: 16}
        body["messages"] = [{"role": "user", "content": SYNTHETIC_PROMPT}]
        if not _egress_allowed(url):
            return _failed("PROVIDER_UNREACHABLE", True)
        return self._run_with_deadline(url, headers, body)

    def _run_with_deadline(
        self, url: str, headers: dict[str, str], body: dict[str, object]
    ) -> ProbeOutcome:
        result: list[ProbeOutcome] = []

        def work() -> None:
            try:
                result.append(self._send(url, headers, body))
            except Exception:  # message may embed the URL; never propagate it
                result.append(_failed("PROVIDER_UNREACHABLE", True))

        worker = threading.Thread(target=work, daemon=True)
        worker.start()
        worker.join(self._timeout_s)
        return result[0] if result else _failed("PROVIDER_UNREACHABLE", True)

    def _send(self, url: str, headers: dict[str, str], body: dict[str, object]) -> ProbeOutcome:
        try:
            with (
                httpx.Client(
                    transport=self._transport,
                    timeout=self._timeout_s,
                    follow_redirects=False,
                    verify=True,
                    trust_env=False,
                ) as client,
                client.stream("POST", url, headers=headers, json=body) as response,
            ):
                status = response.status_code
                read = 0
                for chunk in response.iter_bytes():
                    read += len(chunk)
                    if read >= MAX_READ_BYTES:
                        break
        except httpx.HTTPError:
            return _failed("PROVIDER_UNREACHABLE", True)
        return map_status(status)
