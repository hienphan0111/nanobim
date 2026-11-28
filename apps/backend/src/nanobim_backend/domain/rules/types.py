"""Frozen dataclasses mirroring check-core ``rules/types.ts``."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

FindingSeverity = Literal["LOW", "MEDIUM", "HIGH", "CRITICAL"]
FINDING_SEVERITIES: tuple[FindingSeverity, ...] = ("LOW", "MEDIUM", "HIGH", "CRITICAL")

# ``builtin:<NAME>`` or ``shared:<lowercase guid>``.
FieldId = str


@dataclass(frozen=True)
class Equals:
    field: FieldId
    value: str
    op: Literal["EQUALS"] = "EQUALS"


@dataclass(frozen=True)
class In:
    field: FieldId
    values: tuple[str, ...]
    op: Literal["IN"] = "IN"


@dataclass(frozen=True)
class NotEmpty:
    field: FieldId
    op: Literal["NOT_EMPTY"] = "NOT_EMPTY"


@dataclass(frozen=True)
class Empty:
    field: FieldId
    op: Literal["EMPTY"] = "EMPTY"


Predicate = Equals | In | NotEmpty | Empty


@dataclass(frozen=True)
class Required:
    field: FieldId
    kind: Literal["REQUIRED"] = "REQUIRED"


@dataclass(frozen=True)
class Enum:
    field: FieldId
    allowed: tuple[str, ...]
    kind: Literal["ENUM"] = "ENUM"


@dataclass(frozen=True)
class Pattern:
    field: FieldId
    pattern: str
    kind: Literal["PATTERN"] = "PATTERN"


@dataclass(frozen=True)
class Unique:
    field: FieldId
    kind: Literal["UNIQUE"] = "UNIQUE"


Check = Required | Enum | Pattern | Unique


@dataclass(frozen=True)
class RuleVersion:
    rule_id: str
    version: int
    title: str
    message: str
    severity: FindingSeverity
    check: Check
    when: tuple[Predicate, ...] | None = None


@dataclass(frozen=True)
class Ruleset:
    ruleset_id: str
    version: int
    title: str
    rules: tuple[RuleVersion, ...]
