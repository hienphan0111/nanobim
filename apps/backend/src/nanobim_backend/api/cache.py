"""ASGI cache policy: private, revalidated responses; credentials and errors never stored."""

from __future__ import annotations

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

CACHE_CONTROL = "Cache-Control"
DEFAULT_CACHE_CONTROL = "private, no-cache"
NO_STORE = "no-store"
_ERROR_STATUS = 400


def no_store_headers() -> dict[str, str]:
    """Headers for routes returning credential material."""
    return {CACHE_CONTROL: NO_STORE, "Pragma": "no-cache"}


def _merge_vary(headers: MutableHeaders, token: str) -> None:
    existing = [
        v.strip() for value in headers.getlist("vary") for v in value.split(",") if v.strip()
    ]
    if "*" in existing or token.lower() in (v.lower() for v in existing):
        return
    headers["Vary"] = ", ".join([*existing, token])


class CachePolicyMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_policy(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                if message["status"] >= _ERROR_STATUS:
                    headers[CACHE_CONTROL] = NO_STORE
                elif CACHE_CONTROL not in headers:
                    headers[CACHE_CONTROL] = DEFAULT_CACHE_CONTROL
                    _merge_vary(headers, "Authorization")
            await send(message)

        await self.app(scope, receive, send_with_policy)
