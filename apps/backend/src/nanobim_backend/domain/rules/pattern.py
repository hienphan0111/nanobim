"""Bounded pattern grammar parsed by hand, compiled to an NFA (port of check-core ``pattern.ts``).

No regular-expression library is ever used, so matching cannot backtrack:
simulation is O(states x input length). Quantified groups are not supported.
"""

from __future__ import annotations

from dataclasses import dataclass

MAX_PATTERN_LENGTH = 200
MAX_QUANTIFIERS = 10
MAX_REPEAT = 100
MAX_NFA_STATES = 2000

Range = tuple[int, int]


@dataclass(frozen=True)
class CharSet:
    neg: bool
    ranges: tuple[Range, ...]


@dataclass(frozen=True)
class SetNode:
    set: CharSet


@dataclass(frozen=True)
class SeqNode:
    items: tuple[Node, ...]


@dataclass(frozen=True)
class AltNode:
    branches: tuple[Node, ...]


@dataclass(frozen=True)
class RepNode:
    atom: Node
    min: int
    max: int | None


Node = SetNode | SeqNode | AltNode | RepNode


class _Reject(Exception):
    pass


def _reject() -> _Reject:
    return _Reject()


_CLASS_ESCAPES: dict[str, tuple[Range, ...]] = {
    "d": ((48, 57),),
    "w": ((65, 90), (97, 122), (48, 57), (95, 95)),
    "s": ((32, 32), (9, 13), (0xA0, 0xA0)),
}
_LITERAL_ESCAPES = frozenset(".-/\\()[]{}*+?|")
_SPECIAL = frozenset("\\[](){}*+?|^$.")


def _is_quant(c: str | None) -> bool:
    return c in ("?", "*", "+", "{")


class _Parser:
    def __init__(self, s: str) -> None:
        self.s = s
        self.i = 0
        self.quantifiers = 0

    def _at(self, k: int) -> str | None:
        return self.s[k] if k < len(self.s) else None

    def parse(self) -> Node:
        n = self._alt(0)
        if self.i < len(self.s):
            raise _reject()  # stray ")"
        return n

    def _alt(self, depth: int) -> Node:
        branches = [self._seq(depth)]
        while self._at(self.i) == "|":
            self.i += 1
            branches.append(self._seq(depth))
        return branches[0] if len(branches) == 1 else AltNode(tuple(branches))

    def _seq(self, depth: int) -> Node:
        items: list[Node] = []
        while True:
            c = self._at(self.i)
            if c is None or c == "|":
                break
            if c == ")":
                if depth == 0:
                    raise _reject()
                break
            if _is_quant(c):
                raise _reject()  # nothing to quantify
            is_group = c == "("
            atom = self._group(depth) if is_group else self._atom()
            if _is_quant(self._at(self.i)):
                if is_group:
                    raise _reject()  # quantified groups are not supported
                items.append(self._quantify(atom))
            else:
                items.append(atom)
        return SeqNode(tuple(items))

    def _group(self, depth: int) -> Node:
        self.i += 1  # (
        if self._at(self.i) == "?":
            if self._at(self.i + 1) != ":":
                raise _reject()
            self.i += 2
        n = self._alt(depth + 1)
        if self._at(self.i) != ")":
            raise _reject()
        self.i += 1
        return n

    def _quantify(self, atom: Node) -> Node:
        self.quantifiers += 1
        if self.quantifiers > MAX_QUANTIFIERS:
            raise _reject()
        c = self.s[self.i]
        self.i += 1
        lo: int
        hi: int | None
        if c == "?":
            lo, hi = 0, 1
        elif c == "*":
            lo, hi = 0, None
        elif c == "+":
            lo, hi = 1, None
        else:
            lo = self._repeat_count()
            hi = lo
            if self._at(self.i) == ",":
                self.i += 1
                hi = None if self._at(self.i) == "}" else self._repeat_count()
            if self._at(self.i) != "}" or (hi is not None and lo > hi):
                raise _reject()
            self.i += 1
        if _is_quant(self._at(self.i)):
            raise _reject()  # quantifier after quantifier
        return RepNode(atom, lo, hi)

    def _repeat_count(self) -> int:
        start = self.i
        count = 0
        while True:
            d = self._at(self.i)
            if d is None or d < "0" or d > "9":
                break
            count = count * 10 + (ord(d) - 48)
            if count > MAX_REPEAT:
                raise _reject()
            self.i += 1
        if self.i == start:
            raise _reject()
        return count

    def _escape(self) -> str:
        n = self._at(self.i + 1)
        if n is None:
            raise _reject()
        self.i += 2
        return n

    def _atom(self) -> Node:
        c = self.s[self.i]
        if c == "\\":
            n = self._escape()
            cls = _CLASS_ESCAPES.get(n)
            if cls is not None:
                return SetNode(CharSet(False, cls))
            if n not in _LITERAL_ESCAPES:
                raise _reject()
            return SetNode(CharSet(False, ((ord(n), ord(n)),)))
        if c == ".":
            self.i += 1
            return SetNode(CharSet(True, ((10, 10), (13, 13))))
        if c == "[":
            return self._klass()
        if c in _SPECIAL:
            raise _reject()
        self.i += 1
        return SetNode(CharSet(False, ((ord(c), ord(c)),)))

    def _member(self) -> int | tuple[Range, ...]:
        """One class member: a literal code point (int) or a class escape (ranges)."""
        c = self._at(self.i)
        if c is None or c in ("[", "^", "$"):
            raise _reject()
        if c == "\\":
            n = self._escape()
            cls = _CLASS_ESCAPES.get(n)
            if cls is not None:
                return cls
            if n not in _LITERAL_ESCAPES:
                raise _reject()
            return ord(n)
        self.i += 1
        return ord(c)

    def _klass(self) -> Node:
        self.i += 1  # [
        neg = False
        if self._at(self.i) == "^":
            neg = True
            self.i += 1
        ranges: list[Range] = []
        while self._at(self.i) != "]":
            m = self._member()
            # An unescaped "-" is a range operator only when followed by something other than "]".
            is_range = (
                self._at(self.i) == "-"
                and self._at(self.i + 1) != "]"
                and self._at(self.i + 1) is not None
            )
            if isinstance(m, tuple):
                if is_range:
                    raise _reject()  # class escape as range start
                ranges.extend(m)
            elif is_range:
                self.i += 1
                e = self._member()
                if isinstance(e, tuple) or m > e:
                    raise _reject()
                ranges.append((m, e))
            else:
                ranges.append((m, m))
        if not ranges:
            raise _reject()
        self.i += 1  # ]
        return SetNode(CharSet(neg, tuple(ranges)))


# NFA: kind 0 = consume a code point in ``set`` then go to ``a``;
# kind 1 = epsilon split to ``a`` and ``b``; kind 2 = accept.
class _State:
    __slots__ = ("a", "b", "kind", "set")

    def __init__(self, kind: int, cset: CharSet | None, a: int, b: int) -> None:
        self.kind = kind
        self.set = cset
        self.a = a
        self.b = b


def _set_matches(cset: CharSet, c: int) -> bool:
    hit = False
    for lo, hi in cset.ranges:
        if lo <= c <= hi:
            hit = True
            break
    return hit != cset.neg


def _build(root: Node) -> tuple[list[_State], int, int]:
    states: list[_State] = []

    def add(kind: int, cset: CharSet | None, a: int, b: int) -> int:
        if len(states) >= MAX_NFA_STATES:
            raise _reject()
        states.append(_State(kind, cset, a, b))
        return len(states) - 1

    def comp(n: Node, nxt: int) -> int:
        if isinstance(n, SetNode):
            return add(0, n.set, nxt, -1)
        if isinstance(n, SeqNode):
            t = nxt
            for item in reversed(n.items):
                t = comp(item, t)
            return t
        if isinstance(n, AltNode):
            starts = [comp(b, nxt) for b in n.branches]
            t = starts[-1]
            for k in range(len(starts) - 2, -1, -1):
                t = add(1, None, starts[k], t)
            return t
        t = nxt
        if n.max is None:
            loop = add(1, None, -1, nxt)
            states[loop].a = comp(n.atom, loop)
            t = loop
        else:
            for _ in range(n.max - n.min):
                t = add(1, None, comp(n.atom, t), nxt)
        for _ in range(n.min):
            t = comp(n.atom, t)
        return t

    accept = add(2, None, -1, -1)
    start = comp(root, accept)
    return states, start, accept


class PatternMatcher:
    """Compiled pattern; ``test`` is a full-string match in O(states x input length)."""

    def __init__(self, states: list[_State], start: int, accept: int) -> None:
        self._states = states
        self._start = start
        self._accept = accept

    def test(self, value: str) -> bool:
        states = self._states
        seen = [-1] * len(states)
        gen = 0

        def close(s: int, into: list[int]) -> None:
            stack = [s]
            while stack:
                x = stack.pop()
                if seen[x] == gen:
                    continue
                seen[x] = gen
                st = states[x]
                if st.kind == 1:
                    stack.append(st.a)
                    stack.append(st.b)
                else:
                    into.append(x)

        cur: list[int] = []
        close(self._start, cur)
        for ch in value:
            c = ord(ch)
            gen += 1
            nxt: list[int] = []
            for x in cur:
                st = states[x]
                if st.kind == 0 and st.set is not None and _set_matches(st.set, c):
                    close(st.a, nxt)
            cur = nxt
            if not cur:
                return False
        return self._accept in cur


def compile_pattern(pattern: object) -> PatternMatcher | None:
    """Compile a pattern, or return None when outside the grammar or over the state cap."""
    if not isinstance(pattern, str) or len(pattern) > MAX_PATTERN_LENGTH:
        return None
    try:
        states, start, accept = _build(_Parser(pattern).parse())
    except (_Reject, RecursionError):
        return None
    return PatternMatcher(states, start, accept)


def is_safe_pattern(pattern: object) -> bool:
    return compile_pattern(pattern) is not None
