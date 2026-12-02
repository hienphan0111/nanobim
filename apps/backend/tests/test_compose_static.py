"""Static checks for ``deploy/compose.yaml`` and the dev Keycloak realm (no Docker needed)."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, cast

import pytest
import yaml

DEPLOY = Path(__file__).resolve().parents[3] / "deploy"
REQUIRED_SERVICES = ("postgres", "rustfs", "keycloak", "api", "worker", "migrate")
HEALTHCHECKED = ("postgres", "rustfs", "keycloak")
SECRET_NAME = re.compile(r"PASSWORD|SECRET|KEY")
REFERENCE = re.compile(r"^\$\{[A-Za-z_][A-Za-z0-9_]*(:?[-?][^}]*)?\}$")


def load_compose(text: str) -> dict[str, Any]:
    return cast("dict[str, Any]", yaml.safe_load(text))


def image_problems(compose: dict[str, Any]) -> list[str]:
    problems: list[str] = []
    for name, service in compose["services"].items():
        image = service.get("image")
        if image is None:
            continue  # built locally
        last = image.rsplit("/", 1)[-1]
        if "@" in last:
            continue  # pinned by digest
        if ":" not in last:
            problems.append(f"{name}: image {image!r} has no tag")
        elif last.split(":", 1)[1] in ("", "latest"):
            problems.append(f"{name}: image {image!r} uses a floating tag")
    return problems


def secret_problems(compose: dict[str, Any]) -> list[str]:
    problems: list[str] = []
    for name, service in compose["services"].items():
        env = service.get("environment") or {}
        if isinstance(env, list):
            env = dict(item.split("=", 1) for item in env)
        for key, value in env.items():
            if SECRET_NAME.search(key.upper()) and not REFERENCE.match(str(value)):
                problems.append(f"{name}: {key} is not a ${{...}} reference")
    return problems


@pytest.fixture(scope="module")
def compose() -> dict[str, Any]:
    return load_compose((DEPLOY / "compose.yaml").read_text(encoding="utf-8"))


def test_images_have_exact_tags(compose: dict[str, Any]) -> None:
    assert image_problems(compose) == []


@pytest.mark.parametrize("tag", ["latest"])
def test_checker_rejects_floating_tag(tag: str) -> None:
    text = f"services:\n  db:\n    image: postgres:{tag}\n"
    assert image_problems(load_compose(text)) != []


def test_checker_rejects_missing_tag() -> None:
    assert image_problems(load_compose("services:\n  db:\n    image: postgres\n")) != []


def test_checker_rejects_untagged_image_behind_registry_port() -> None:
    text = "services:\n  db:\n    image: localhost:5000/postgres\n"
    assert image_problems(load_compose(text)) != []


def test_required_services_and_healthchecks(compose: dict[str, Any]) -> None:
    services = compose["services"]
    for name in REQUIRED_SERVICES:
        assert name in services
    for name in HEALTHCHECKED:
        assert services[name].get("healthcheck", {}).get("test"), name


def test_commands(compose: dict[str, Any]) -> None:
    services = compose["services"]
    assert services["worker"]["command"] == ["python", "-m", "nanobim_backend.worker"]
    migrate = services["migrate"]["command"]
    assert migrate[:2] == ["sh", "-c"]
    script = migrate[2]
    assert "nanobim_backend.infra.migrate upgrade" in script
    assert "seed-tenant" in script
    # Expand the container environment, so issuer characters cannot become shell source.
    assert '--issuer "$${NANOBIM_OIDC_ISSUER}"' in script
    assert script.index("migrate upgrade") < script.index("seed-tenant")
    assert "&&" in script
    assert services["keycloak"]["command"] == ["start-dev", "--import-realm"]


def test_migrate_gates_api_and_worker(compose: dict[str, Any]) -> None:
    for name in ("api", "worker"):
        dep = compose["services"][name]["depends_on"]["migrate"]
        assert dep["condition"] == "service_completed_successfully"


def test_secret_env_values_are_references(compose: dict[str, Any]) -> None:
    assert secret_problems(compose) == []


def test_checker_rejects_secret_literal() -> None:
    text = "services:\n  db:\n    image: x:1\n    environment:\n      DB_PASSWORD: hunter2\n"
    assert secret_problems(load_compose(text)) != []


def test_env_example_covers_every_variable(compose: dict[str, Any]) -> None:
    text = (DEPLOY / "compose.yaml").read_text(encoding="utf-8")
    used = set(re.findall(r"(?<!\$)\$\{([A-Za-z_][A-Za-z0-9_]*)", text))
    listed = {
        line.split("=", 1)[0]
        for line in (DEPLOY / ".env.example").read_text(encoding="utf-8").splitlines()
        if "=" in line and not line.startswith("#")
    }
    assert used <= listed


def test_realm_desktop_client_is_public_with_pkce() -> None:
    realm = json.loads((DEPLOY / "keycloak" / "realm-dev.json").read_text(encoding="utf-8"))
    assert realm["realm"] == "nanobim-dev"
    assert realm["sslRequired"] != "none"  # DEC2-04: HTTPS is mandatory for the issuer
    (client,) = [c for c in realm["clients"] if c["clientId"] == "nanobim-desktop"]
    assert client["publicClient"] is True
    assert client["attributes"]["pkce.code.challenge.method"] == "S256"
    assert client["redirectUris"] == ["http://127.0.0.1/*"]
    assert "secret" not in client
    for user in realm["users"]:
        for cred in user["credentials"]:
            assert re.fullmatch(r"\$\{[A-Z_]+\}", cred["value"])


def test_realm_access_token_outlives_a_working_session() -> None:
    # The desktop does not renew its access token yet: Keycloak's 5-minute default ends the session.
    realm = json.loads((DEPLOY / "keycloak" / "realm-dev.json").read_text(encoding="utf-8"))
    assert realm["accessTokenLifespan"] >= 8 * 3600
    assert realm["ssoSessionIdleTimeout"] >= realm["accessTokenLifespan"]


def keycloak_tls_problems(compose: dict[str, Any]) -> list[str]:
    service = compose["services"]["keycloak"]
    env = service.get("environment") or {}
    problems: list[str] = []
    if str(env.get("KC_HTTP_ENABLED", "true")).lower() != "false":
        problems.append("KC_HTTP_ENABLED must be false")
    for var in ("KC_HTTPS_CERTIFICATE_FILE", "KC_HTTPS_CERTIFICATE_KEY_FILE"):
        if not env.get(var):
            problems.append(f"{var} is not set")
    for port in service.get("ports", []):
        if str(port).rsplit(":", 1)[-1] == "8080":
            problems.append(f"HTTP port published: {port}")
    return problems


def test_keycloak_serves_https_only(compose: dict[str, Any]) -> None:
    assert keycloak_tls_problems(compose) == []


def test_checker_rejects_keycloak_http_enabled() -> None:
    text = (
        "services:\n  keycloak:\n    environment:\n      KC_HTTP_ENABLED: 'true'\n"
        "      KC_HTTPS_CERTIFICATE_FILE: /c.pem\n      KC_HTTPS_CERTIFICATE_KEY_FILE: /k.pem\n"
    )
    assert keycloak_tls_problems(load_compose(text)) != []


def test_checker_rejects_missing_certificate_file() -> None:
    text = (
        "services:\n  keycloak:\n    environment:\n      KC_HTTP_ENABLED: 'false'\n"
        "      KC_HTTPS_CERTIFICATE_KEY_FILE: /k.pem\n"
    )
    assert keycloak_tls_problems(load_compose(text)) != []


@pytest.mark.parametrize("name", ["README.md", ".env.example"])
def test_no_http_issuer_documented(name: str) -> None:
    text = (DEPLOY / name).read_text(encoding="utf-8")
    assert not re.search(r"http://(localhost|127\.0\.0\.1):\d+/realms", text)


def test_backend_services_fetch_oidc_from_keycloak_service_and_trust_dev_ca(
    compose: dict[str, Any],
) -> None:
    for name in ("api", "worker"):
        service = compose["services"][name]
        env = service["environment"]
        assert env["NANOBIM_OIDC_DISCOVERY_URL"] == (
            "https://keycloak:8443/realms/nanobim-dev/.well-known/openid-configuration"
        )
        assert env["SSL_CERT_FILE"] == "/certs/rootCA.pem"
        assert "./certs/rootCA.pem:/certs/rootCA.pem:ro" in service["volumes"]


@pytest.mark.parametrize("name", ["dev-certs.sh", "dev-certs.ps1"])
def test_dev_certificate_covers_keycloak_service_name(name: str) -> None:
    text = (DEPLOY / name).read_text(encoding="utf-8")
    (mkcert_line,) = [ln for ln in text.splitlines() if "-cert-file" in ln]
    assert mkcert_line.split()[-3:] == ["localhost", "127.0.0.1", "keycloak"]
    assert "rootCA.pem" in text


def test_realm_desktop_client_maps_api_audience(compose: dict[str, Any]) -> None:
    realm = json.loads((DEPLOY / "keycloak" / "realm-dev.json").read_text(encoding="utf-8"))
    (client,) = [c for c in realm["clients"] if c["clientId"] == "nanobim-desktop"]
    (mapper,) = [
        m for m in client["protocolMappers"] if m["protocolMapper"] == "oidc-audience-mapper"
    ]
    assert mapper["config"]["included.custom.audience"] == "nanobim-api"
    assert mapper["config"]["access.token.claim"] == "true"
    env = (DEPLOY / ".env.example").read_text(encoding="utf-8")
    assert "OIDC_AUDIENCE=nanobim-api" in env.splitlines()


def test_realm_defines_org_admin_role_and_assigns_it_to_dev_admin() -> None:
    realm = json.loads((DEPLOY / "keycloak" / "realm-dev.json").read_text(encoding="utf-8"))
    assert "nanobim-org-admin" in [r["name"] for r in realm["roles"]["realm"]]
    admins = [u for u in realm["users"] if "nanobim-org-admin" in u.get("realmRoles", [])]
    assert [u["username"] for u in admins] == ["dev-admin@nanobim.test"]
    (client,) = [c for c in realm["clients"] if c["clientId"] == "nanobim-desktop"]
    assert "roles" in client["defaultClientScopes"]


def test_api_mounts_license_key_read_only_and_configures_modules(compose: dict[str, Any]) -> None:
    api = compose["services"]["api"]
    env = api["environment"]
    assert env["NANOBIM_LICENSE_SIGNING_KEY_FILE"] == "${LICENSE_SIGNING_KEY_FILE}"
    assert env["NANOBIM_LICENSE_MODULES"] == "${NANOBIM_LICENSE_MODULES}"
    mount = "./certs/license-signing-key.pem:/run/license/license-signing-key.pem:ro"
    assert mount in api["volumes"]
    assert "NANOBIM_LICENSE_SIGNING_KEY_FILE" not in compose["services"]["worker"]["environment"]
    lines = (DEPLOY / ".env.example").read_text(encoding="utf-8").splitlines()
    assert "NANOBIM_LICENSE_MODULES=core" in lines


@pytest.mark.parametrize("name", ["dev-license-key.sh", "dev-license-key.ps1"])
def test_license_key_scripts_generate_p256_without_overwriting(name: str) -> None:
    text = (DEPLOY / name).read_text(encoding="utf-8")
    assert "openssl ecparam -name prime256v1 -genkey | openssl pkcs8 -topk8 -nocrypt" in text
    assert "license-signing-key.pem" in text
    assert "not overwriting" in text


def test_api_signs_presigned_urls_for_the_public_endpoint(compose: dict[str, Any]) -> None:
    env = compose["services"]["api"]["environment"]
    assert env["NANOBIM_S3_PUBLIC_ENDPOINT"] == "${NANOBIM_S3_PUBLIC_ENDPOINT}"
    assert env["NANOBIM_OBJECT_STORE_ENDPOINT"] == "http://rustfs:9000"
    lines = (DEPLOY / ".env.example").read_text(encoding="utf-8").splitlines()
    assert "NANOBIM_S3_PUBLIC_ENDPOINT=http://127.0.0.1:9000" in lines


def test_compose_does_not_run_seed_families() -> None:
    assert "seed-families" not in (DEPLOY / "compose.yaml").read_text(encoding="utf-8")


def _env(service: dict[str, Any]) -> dict[str, Any]:
    return cast("dict[str, Any]", service["environment"])


def test_keycloak_data_volume_is_writable_directory(compose: dict[str, Any]) -> None:
    volumes = compose["services"]["keycloak"]["volumes"]
    assert "keycloak-data:/opt/keycloak/data" in volumes


def test_realm_client_has_basic_scope() -> None:
    realm = json.loads((DEPLOY / "keycloak" / "realm-dev.json").read_text(encoding="utf-8"))
    (client,) = [c for c in realm["clients"] if c["clientId"] == "nanobim-desktop"]
    assert "basic" in client["defaultClientScopes"]


@pytest.mark.parametrize("name", ["api", "worker"])
def test_contracts_mounted_and_configured(compose: dict[str, Any], name: str) -> None:
    service = compose["services"][name]
    assert "../docs/prd/contracts:/contracts:ro" in service["volumes"]
    assert _env(service)["NANOBIM_CONTRACTS_DIR"] == "/contracts"


@pytest.mark.parametrize("name", ["api", "worker", "migrate"])
def test_object_store_credentials_are_references(compose: dict[str, Any], name: str) -> None:
    env = _env(compose["services"][name])
    assert env["NANOBIM_OBJECT_STORE_ACCESS_KEY"] == "${RUSTFS_ACCESS_KEY}"
    assert env["NANOBIM_OBJECT_STORE_SECRET_KEY"] == "${RUSTFS_SECRET_KEY}"


def test_migrate_ensures_bucket_after_seed_tenant(compose: dict[str, Any]) -> None:
    migrate = compose["services"]["migrate"]
    script = " ".join(migrate["command"])
    assert script.index("seed-tenant") < script.index("ensure-bucket")
    assert migrate["depends_on"]["rustfs"]["condition"] == "service_healthy"


@pytest.mark.parametrize("name", ["README.md", ".env.example"])
def test_presign_endpoint_is_not_localhost(name: str) -> None:
    text = (DEPLOY / name).read_text(encoding="utf-8")
    assert "http://localhost:" not in text
