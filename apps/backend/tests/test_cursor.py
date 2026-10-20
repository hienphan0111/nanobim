import base64
import dataclasses

import pytest

from nanobim_backend.domain.cursor import CursorBinding, CursorInvalid, decode_cursor, encode_cursor

SECRET = "k" * 40
BINDING = CursorBinding(
    operation_id="listMembers",
    tenant_id="tenant-1",
    caller_id="caller-secret-id",
    scope_id="project-1",
    filter_hash="filterhash-abc123",
    snapshot_token="snap-1",
)
POSITION = ("2026-10-20T12:00:00Z", "0b0b9a53-5d1c-4b43-9d2f-3d6a0d6c2a11")


def _token() -> str:
    return encode_cursor(SECRET, BINDING, POSITION)


def test_round_trip() -> None:
    assert decode_cursor(SECRET, _token(), BINDING) == POSITION


def test_round_trip_without_snapshot() -> None:
    b = dataclasses.replace(BINDING, snapshot_token=None)
    assert decode_cursor(SECRET, encode_cursor(SECRET, b, POSITION), b) == POSITION


@pytest.mark.parametrize(
    "field,value",
    [
        ("operation_id", "listIssues"),
        ("tenant_id", "tenant-2"),
        ("caller_id", "other"),
        ("scope_id", "project-2"),
        ("filter_hash", "other"),
        ("snapshot_token", "snap-2"),
        ("snapshot_token", None),
    ],
)
def test_binding_change_rejected(field: str, value: str | None) -> None:
    changed = {**dataclasses.asdict(BINDING), field: value}
    with pytest.raises(CursorInvalid):
        decode_cursor(SECRET, _token(), CursorBinding(**changed))


def test_flipped_character_rejected() -> None:
    token = _token()
    for i in (0, len(token) // 2, len(token) - 1):
        flipped = token[:i] + ("A" if token[i] != "A" else "B") + token[i + 1 :]
        with pytest.raises(CursorInvalid):
            decode_cursor(SECRET, flipped, BINDING)


@pytest.mark.parametrize("position", [("a",), ("ab",), ("abc",)])
def test_every_last_character_change_rejected(position: tuple[str, ...]) -> None:
    token = encode_cursor(SECRET, BINDING, position)
    # Changing unused base64 pad bits must not create another accepted spelling.
    for character in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_":
        if character != token[-1]:
            with pytest.raises(CursorInvalid):
                decode_cursor(SECRET, token[:-1] + character, BINDING)


def test_padded_token_rejected() -> None:
    token = encode_cursor(SECRET, BINDING, ("a", "b"))
    padded = token + "=" * (-len(token) % 4)
    assert padded != token
    with pytest.raises(CursorInvalid):
        decode_cursor(SECRET, padded, BINDING)


def test_standard_base64_alphabet_rejected() -> None:
    token = _token()
    standard = token.replace("-", "+").replace("_", "/")
    assert standard != token
    with pytest.raises(CursorInvalid):
        decode_cursor(SECRET, standard, BINDING)


@pytest.mark.parametrize("bad", ["", "!!!not base64!!!", "x" * 10_240, "é" * 10, "AAAA"])
def test_garbage_rejected(bad: str) -> None:
    with pytest.raises(CursorInvalid):
        decode_cursor(SECRET, bad, BINDING)


def test_truncation_rejected() -> None:
    token = _token()
    for n in (1, 10, len(token) - 4):
        with pytest.raises(CursorInvalid):
            decode_cursor(SECRET, token[:n], BINDING)


def test_other_secret_rejected() -> None:
    with pytest.raises(CursorInvalid):
        decode_cursor("z" * 40, _token(), BINDING)


def test_binding_not_in_token() -> None:
    token = _token()
    raw = base64.urlsafe_b64decode(token + "=" * (-len(token) % 4))
    assert "=" not in token
    for needle in (BINDING.caller_id, BINDING.filter_hash, BINDING.tenant_id):
        assert needle.encode() not in raw
        assert needle not in token
