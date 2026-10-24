import hashlib
import hmac
import uuid

import pytest

from nanobim_backend.api.main import create_app
from nanobim_backend.app.messages import CREDENTIAL_REF_INVALID, MESSAGES
from nanobim_backend.app.ports import CredentialDecryptError
from nanobim_backend.domain.provider_credentials import (
    PROVIDER_KINDS,
    credential_aad,
    format_ref,
    parse_ref,
)
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.credential_cipher import AesGcmCredentialCipher

KEK = bytes(range(32))
OTHER_KEK = bytes(range(1, 33))
T, C = uuid.uuid4(), uuid.uuid4()
AAD = credential_aad(T, C, "anthropic")


def _b64(raw: bytes) -> str:
    import base64

    return base64.b64encode(raw).decode()


def test_round_trip_including_non_ascii() -> None:
    cipher = AesGcmCredentialCipher(KEK, "k1")
    for text in ("a", "sk-ant-" + "x" * 4089, "khóa-bí-mật-Ư✓" * 10):
        ct, nonce = cipher.encrypt(text, AAD)
        assert cipher.decrypt(ct, nonce, AAD) == text


def test_fresh_nonce_and_ciphertext_hides_plaintext() -> None:
    cipher = AesGcmCredentialCipher(KEK, "k1")
    a, b = cipher.encrypt("sk-secret-value", AAD), cipher.encrypt("sk-secret-value", AAD)
    assert a[1] != b[1] and a[0] != b[0]
    assert len(a[1]) == len(b[1]) == 12
    assert b"sk-secret-value" not in a[0]


def test_decrypt_failures() -> None:
    cipher = AesGcmCredentialCipher(KEK, "k1")
    ct, nonce = cipher.encrypt("sk-secret", AAD)
    wrong_aads = (
        credential_aad(uuid.uuid4(), C, "anthropic"),
        credential_aad(T, uuid.uuid4(), "anthropic"),
        credential_aad(T, C, "openai"),
    )
    for aad in wrong_aads:
        with pytest.raises(CredentialDecryptError):
            cipher.decrypt(ct, nonce, aad)
    with pytest.raises(CredentialDecryptError):
        cipher.decrypt(bytes([ct[0] ^ 1]) + ct[1:], nonce, AAD)
    with pytest.raises(CredentialDecryptError):
        cipher.decrypt(ct, bytes(12), AAD)
    with pytest.raises(CredentialDecryptError):
        AesGcmCredentialCipher(OTHER_KEK, "k1").decrypt(ct, nonce, AAD)


def test_fingerprint_uses_derived_key() -> None:
    cipher = AesGcmCredentialCipher(KEK, "k1")
    fp = cipher.fingerprint("sk-x")
    assert fp == cipher.fingerprint("sk-x")
    assert fp != AesGcmCredentialCipher(OTHER_KEK, "k1").fingerprint("sk-x")
    assert fp != hashlib.sha256(b"sk-x").hexdigest()
    assert fp != hmac.new(KEK, b"sk-x", hashlib.sha256).hexdigest()
    assert fp == fp.lower() and len(fp) == 64


def test_repr_hides_key() -> None:
    cipher = AesGcmCredentialCipher(KEK, "k1")
    text = repr(cipher)
    assert KEK.hex() not in text and _b64(KEK) not in text and "k1" in text


def test_settings_repr_hides_kek(env: dict[str, str]) -> None:
    env["NANOBIM_CREDENTIAL_KEK"] = _b64(KEK)
    assert _b64(KEK) not in repr(Settings.from_env(env))


def test_create_app_wiring(env: dict[str, str]) -> None:
    assert create_app(Settings.from_env(env)).state.credential_cipher is None
    env["NANOBIM_CREDENTIAL_KEK"] = _b64(KEK)
    app = create_app(Settings.from_env(env))
    assert isinstance(app.state.credential_cipher, AesGcmCredentialCipher)


def test_ref_round_trip_and_rejections() -> None:
    u = uuid.uuid4()
    assert parse_ref(format_ref(u)) == u
    for bad in ("", "cred_", "cred_not-a-uuid", format_ref(u).upper(), str(u), 5, None, "c" * 101):
        assert parse_ref(bad) is None
    assert parse_ref("cred_" + str(u).upper()) is None
    assert parse_ref("cred_{" + str(u) + "}") is None
    assert parse_ref("cred_00000000-0000-4000-8000-0000000000c1") is not None


def test_constants_and_message() -> None:
    assert PROVIDER_KINDS == ("anthropic", "openai", "openai_compatible")
    assert MESSAGES[CREDENTIAL_REF_INVALID]
    assert credential_aad(T, C, "openai") == T.bytes + C.bytes + b"openai"


def test_config_kek_variants(env: dict[str, str]) -> None:
    loaded = Settings.from_env(env)
    assert loaded.credential_kek is None and loaded.credential_kek_id == "k1"
    env["NANOBIM_CREDENTIAL_KEK"] = _b64(KEK)
    env["NANOBIM_CREDENTIAL_KEK_ID"] = "prod_2-a"
    loaded = Settings.from_env(env)
    assert loaded.credential_kek == KEK and loaded.credential_kek_id == "prod_2-a"


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("KEK", _b64(bytes(31))),
        ("KEK", _b64(bytes(33))),
        ("KEK", "not*base64!!"),
        ("KEK", _b64(KEK).replace("+", "-").replace("/", "_") + "-"),
        ("KEK_ID", "bad id"),
        ("KEK_ID", "x" * 33),
        ("KEK_ID", "ké"),
    ],
)
def test_config_rejects_bad_values(env: dict[str, str], name: str, value: str) -> None:
    env["NANOBIM_CREDENTIAL_" + name] = value
    with pytest.raises(ConfigError) as info:
        Settings.from_env(env)
    assert "NANOBIM_CREDENTIAL_" + name in str(info.value)
    assert value not in str(info.value)
