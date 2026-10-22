"""getEntitlements, the license signer and the license settings on real PostgreSQL."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app, create_app_from_env
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.license_signer import Es256LicenseSigner, load_license_signer
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user

URL = "/v2/me/entitlements"
KEY = ec.generate_private_key(ec.SECP256R1())
OTHER = ec.generate_private_key(ec.SECP256R1())


def pem(key: ec.EllipticCurvePrivateKey) -> bytes:
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env(
        {**env, "NANOBIM_OIDC_ISSUER": ISSUER, "NANOBIM_LICENSE_MODULES": " core, ,cad-to-bim"}
    )
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: SqlUnitOfWork(db_engine),
        license_signer=Es256LicenseSigner(KEY),
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


def get(client: TestClient, sub: str) -> httpx.Response:
    resp: httpx.Response = client.get(URL, headers=token(sub))
    return resp


def test_entitlements_body_token_and_headers(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    resp = get(client, sub)
    assert resp.status_code == 200
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "getEntitlements", resp)
    assert resp.headers["Cache-Control"] == "no-store"
    body = resp.json()
    assert body["tenantId"] == str(t) and body["state"] == "ACTIVE" and body["interim"] is True
    assert body["modules"] == [
        {"moduleId": "core", "enabled": True},
        {"moduleId": "cad-to-bim", "enabled": True},
    ]
    assert body["checkedAt"].endswith("Z") and body["exp"].endswith("Z")
    # Verify temporal claims against the same clock used to issue the token.
    with patch("jwt.api_jwt.datetime", wraps=datetime) as clock:
        clock.now.return_value = NOW
        claims = jwt.decode(body["licenseToken"], KEY.public_key(), algorithms=["ES256"])
    assert set(claims) == {"tid", "state", "modules", "iat", "exp"}
    assert claims["tid"] == body["tenantId"] and claims["state"] == "ACTIVE"
    assert claims["modules"] == ["core", "cad-to-bim"]
    assert claims["exp"] - claims["iat"] == 14 * 86400
    assert claims["exp"] == int(datetime.fromisoformat(body["exp"]).timestamp())
    assert claims["iat"] == int(datetime.fromisoformat(body["checkedAt"]).timestamp())
    assert jwt.get_unverified_header(body["licenseToken"]) == {"alg": "ES256", "typ": "JWT"}


def test_token_rejected_by_other_key_and_alg_none(client: TestClient, db_engine: Engine) -> None:
    _, sub = user(db_engine, tenant(db_engine))
    tok = get(client, sub).json()["licenseToken"]
    with pytest.raises(jwt.InvalidSignatureError):
        jwt.decode(tok, OTHER.public_key(), algorithms=["ES256"])
    _, payload, _ = tok.split(".")
    none_header = jwt.utils.base64url_encode(b'{"alg":"none","typ":"JWT"}').decode()
    with pytest.raises(jwt.InvalidAlgorithmError):
        jwt.decode(f"{none_header}.{payload}.", KEY.public_key(), algorithms=["ES256"])


def test_scope_ids_match_rows_and_are_stable(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    first, second = get(client, sub).json(), get(client, sub).json()
    assert first["settingsScopeIds"] == second["settingsScopeIds"]
    with db_engine.connect() as conn:
        rows: dict[str, object] = dict(
            conn.execute(
                text("SELECT kind, id FROM settings_scopes WHERE tenant_id = :t"), {"t": t}
            ).all()
        )
    assert str(rows["USER"]) == first["settingsScopeIds"]["user"]
    assert str(rows["TENANT"]) == first["settingsScopeIds"]["tenant"]


def test_concurrent_first_calls_create_one_row_each(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    with ThreadPoolExecutor(6) as pool:
        ids = {
            str(r.json()["settingsScopeIds"])
            for r in pool.map(lambda _: get(client, sub), range(6))
        }
    assert len(ids) == 1
    with db_engine.connect() as conn:
        n: int = conn.execute(
            text("SELECT count(*) FROM settings_scopes WHERE tenant_id = :t"), {"t": t}
        ).scalar_one()
    assert n == 2


def test_unauthenticated_is_401(client: TestClient) -> None:
    resp = client.get(URL)
    assert resp.status_code == 401
    assert resp.headers["Cache-Control"] == "no-store"


def test_empty_modules_yield_empty_list(env: dict[str, str]) -> None:
    assert Settings.from_env(env).license_modules == ()


def test_modules_are_trimmed_and_ordered(env: dict[str, str]) -> None:
    cfg = Settings.from_env({**env, "NANOBIM_LICENSE_MODULES": " core, ,cad-to-bim"})
    assert cfg.license_modules == ("core", "cad-to-bim")


@pytest.mark.parametrize("raw", ["core,core", "x" * 101])
def test_invalid_modules_rejected(env: dict[str, str], raw: str) -> None:
    with pytest.raises(ConfigError) as info:
        Settings.from_env({**env, "NANOBIM_LICENSE_MODULES": raw})
    assert info.value.variables == ("NANOBIM_LICENSE_MODULES",)


def test_max_length_module_accepted(env: dict[str, str]) -> None:
    assert Settings.from_env({**env, "NANOBIM_LICENSE_MODULES": "x" * 100}).license_modules


def key_file(tmp_path: Path, data: bytes, name: str = "key.pem") -> str:
    path = tmp_path / name
    path.write_bytes(data)
    return str(path)


def public_pem(key: ec.EllipticCurvePrivateKey) -> bytes:
    return key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )


def test_startup_accepts_p256_key(
    env: dict[str, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for k, v in {**env, "NANOBIM_LICENSE_SIGNING_KEY_FILE": key_file(tmp_path, pem(KEY))}.items():
        monkeypatch.setenv(k, v)
    assert isinstance(create_app_from_env(), FastAPI)


def test_startup_rejects_bad_keys(
    env: dict[str, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from cryptography.hazmat.primitives.asymmetric import rsa

    rsa_key = rsa.generate_private_key(65537, 2048).private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    p384 = pem(ec.generate_private_key(ec.SECP384R1()))
    cases: list[str | None] = [
        None,
        str(tmp_path / "missing.pem"),
        key_file(tmp_path, rsa_key, "rsa.pem"),
        key_file(tmp_path, p384, "p384.pem"),
        key_file(tmp_path, public_pem(KEY), "public.pem"),
        key_file(tmp_path, b"not a pem", "invalid.pem"),
    ]
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    for path in cases:
        if path is None:
            monkeypatch.delenv("NANOBIM_LICENSE_SIGNING_KEY_FILE", raising=False)
        else:
            monkeypatch.setenv("NANOBIM_LICENSE_SIGNING_KEY_FILE", path)
        with pytest.raises(ConfigError) as info:
            create_app_from_env()
        assert info.value.variables == ("NANOBIM_LICENSE_SIGNING_KEY_FILE",)
        assert "PRIVATE" not in str(info.value) and "BEGIN" not in str(info.value)


def test_signer_repr_hides_key(tmp_path: Path) -> None:
    signer = load_license_signer(key_file(tmp_path, pem(KEY)))
    assert "PRIVATE" not in repr(signer) and "EllipticCurve" not in repr(signer)
