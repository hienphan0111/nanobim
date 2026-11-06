// Bounded pattern grammar (brief decision 4), parsed by a hand-written parser and compiled to an NFA.
// No RegExp is ever built from a pattern, so matching cannot backtrack.
// shortcut: subset grammar compiled to a linear-time NFA (no RegExp); quantified groups are not supported, revisit if rule authors need them.

export const MAX_PATTERN_LENGTH = 200;
export const MAX_QUANTIFIERS = 10;
export const MAX_REPEAT = 100;
export const MAX_NFA_STATES = 2000;

export interface PatternMatcher {
  /** Full-string match; O(states × input length). */
  test(value: string): boolean;
}

type Range = readonly [number, number];
interface CharSet {
  readonly neg: boolean;
  readonly ranges: readonly Range[];
}
type Node =
  | { readonly t: "set"; readonly set: CharSet }
  | { readonly t: "seq"; readonly items: readonly Node[] }
  | { readonly t: "alt"; readonly branches: readonly Node[] }
  | { readonly t: "rep"; readonly atom: Node; readonly min: number; readonly max: number | null };

class Reject extends Error {}
const reject = (): never => {
  throw new Reject();
};

const cp = (c: string): number => c.codePointAt(0) as number;
const CLASS_ESCAPES: Readonly<Record<string, readonly Range[]>> = {
  d: [[48, 57]],
  w: [
    [65, 90],
    [97, 122],
    [48, 57],
    [95, 95],
  ],
  s: [
    [32, 32],
    [9, 13], // \t \n \v \f \r
    [0xa0, 0xa0],
  ],
};
const LITERAL_ESCAPES = new Set([".", "-", "/", "\\", "(", ")", "[", "]", "{", "}", "*", "+", "?", "|"]);
const SPECIAL = new Set(["\\", "[", "]", "(", ")", "{", "}", "*", "+", "?", "|", "^", "$", "."]);
const isQuant = (c: string | undefined): boolean => c === "?" || c === "*" || c === "+" || c === "{";

class Parser {
  private i = 0;
  private quantifiers = 0;
  constructor(private readonly s: readonly string[]) {}

  parse(): Node {
    const n = this.alt(0);
    if (this.i < this.s.length) reject(); // stray ")"
    return n;
  }

  private alt(depth: number): Node {
    const branches = [this.seq(depth)];
    while (this.s[this.i] === "|") {
      this.i++;
      branches.push(this.seq(depth));
    }
    return branches.length === 1 ? branches[0]! : { t: "alt", branches };
  }

  private seq(depth: number): Node {
    const items: Node[] = [];
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined || c === "|") break;
      if (c === ")") {
        if (depth === 0) reject();
        break;
      }
      if (isQuant(c)) reject(); // nothing to quantify
      const isGroup = c === "(";
      const atom = isGroup ? this.group(depth) : this.atom();
      if (isQuant(this.s[this.i])) {
        if (isGroup) reject(); // quantified groups are not supported
        items.push(this.quantify(atom));
      } else {
        items.push(atom);
      }
    }
    return { t: "seq", items };
  }

  private group(depth: number): Node {
    this.i++; // (
    if (this.s[this.i] === "?") {
      if (this.s[this.i + 1] !== ":") reject();
      this.i += 2;
    }
    const n = this.alt(depth + 1);
    if (this.s[this.i] !== ")") reject();
    this.i++;
    return n;
  }

  private quantify(atom: Node): Node {
    if (++this.quantifiers > MAX_QUANTIFIERS) reject();
    const c = this.s[this.i++]!;
    let min: number;
    let max: number | null;
    if (c === "?") [min, max] = [0, 1];
    else if (c === "*") [min, max] = [0, null];
    else if (c === "+") [min, max] = [1, null];
    else {
      min = this.repeatCount();
      max = min;
      if (this.s[this.i] === ",") {
        this.i++;
        max = this.s[this.i] === "}" ? null : this.repeatCount();
      }
      if (this.s[this.i] !== "}" || (max !== null && min > max)) reject();
      this.i++;
    }
    if (isQuant(this.s[this.i])) reject(); // quantifier after quantifier
    return { t: "rep", atom, min, max };
  }

  private repeatCount(): number {
    const start = this.i;
    let count = 0;
    for (;;) {
      const digit = this.s[this.i];
      if (digit === undefined || digit < "0" || digit > "9") break;
      count = count * 10 + Number(digit);
      if (count > MAX_REPEAT) reject();
      this.i++;
    }
    if (this.i === start) reject();
    return count;
  }

  private escape(): string {
    const n = this.s[this.i + 1];
    if (n === undefined) return reject();
    this.i += 2;
    return n;
  }

  private atom(): Node {
    const c = this.s[this.i]!;
    if (c === "\\") {
      const n = this.escape();
      const cls = CLASS_ESCAPES[n];
      if (cls) return { t: "set", set: { neg: false, ranges: cls } };
      if (!LITERAL_ESCAPES.has(n)) reject();
      return { t: "set", set: { neg: false, ranges: [[cp(n), cp(n)]] } };
    }
    if (c === ".") {
      this.i++;
      return {
        t: "set",
        set: {
          neg: true,
          ranges: [
            [10, 10],
            [13, 13],
          ],
        },
      };
    }
    if (c === "[") return this.klass();
    if (SPECIAL.has(c)) return reject();
    this.i++;
    return { t: "set", set: { neg: false, ranges: [[cp(c), cp(c)]] } };
  }

  /** One class member: a literal code point, or a class escape (returned as ranges). */
  private member(): { lit: number } | { cls: readonly Range[] } {
    const c = this.s[this.i];
    if (c === undefined || c === "[" || c === "^" || c === "$") return reject();
    if (c === "\\") {
      const n = this.escape();
      const cls = CLASS_ESCAPES[n];
      if (cls) return { cls };
      if (!LITERAL_ESCAPES.has(n)) reject();
      return { lit: cp(n) };
    }
    this.i++;
    return { lit: cp(c) };
  }

  private klass(): Node {
    this.i++; // [
    let neg = false;
    if (this.s[this.i] === "^") {
      neg = true;
      this.i++;
    }
    const ranges: Range[] = [];
    while (this.s[this.i] !== "]") {
      const m = this.member();
      // An unescaped "-" is a range operator only when followed by something other than "]".
      const isRange = this.s[this.i] === "-" && this.s[this.i + 1] !== "]" && this.s[this.i + 1] !== undefined;
      if ("cls" in m) {
        if (isRange) reject(); // class escape as range start
        ranges.push(...m.cls);
      } else if (isRange) {
        this.i++;
        const e = this.member();
        if ("cls" in e) return reject();
        if (m.lit > e.lit) reject();
        ranges.push([m.lit, e.lit]);
      } else {
        ranges.push([m.lit, m.lit]);
      }
    }
    if (ranges.length === 0) reject();
    this.i++; // ]
    return { t: "set", set: { neg, ranges } };
  }
}

// NFA: kind 0 = consume a code point in `set` then go to `a`; kind 1 = epsilon split to `a` and `b`; kind 2 = accept.
interface State {
  kind: 0 | 1 | 2;
  set: CharSet | null;
  a: number;
  b: number;
}

function matches(set: CharSet, c: number): boolean {
  let hit = false;
  for (const [lo, hi] of set.ranges) {
    if (c >= lo && c <= hi) {
      hit = true;
      break;
    }
  }
  return hit !== set.neg;
}

/** Builds the NFA; returns the states and the entry state index. */
function build(root: Node): { states: State[]; start: number; accept: number } {
  const states: State[] = [];
  const add = (kind: 0 | 1 | 2, set: CharSet | null, a: number, b: number): number => {
    if (states.length >= MAX_NFA_STATES) reject();
    states.push({ kind, set, a, b });
    return states.length - 1;
  };
  // Compiles `n` so that it continues to state `next`; returns its entry state.
  const comp = (n: Node, next: number): number => {
    switch (n.t) {
      case "set":
        return add(0, n.set, next, -1);
      case "seq": {
        let t = next;
        for (let k = n.items.length - 1; k >= 0; k--) t = comp(n.items[k]!, t);
        return t;
      }
      case "alt": {
        const starts = n.branches.map((b) => comp(b, next));
        let t = starts[starts.length - 1]!;
        for (let k = starts.length - 2; k >= 0; k--) t = add(1, null, starts[k]!, t);
        return t;
      }
      case "rep": {
        let t = next;
        if (n.max === null) {
          const loop = add(1, null, -1, next);
          states[loop]!.a = comp(n.atom, loop);
          t = loop;
        } else {
          for (let k = n.max - n.min; k > 0; k--) t = add(1, null, comp(n.atom, t), next);
        }
        for (let k = 0; k < n.min; k++) t = comp(n.atom, t);
        return t;
      }
    }
  };
  const accept = add(2, null, -1, -1);
  const start = comp(root, accept);
  return { states, start, accept };
}

/** Compiles a pattern, or returns null when it is outside the grammar or over the state cap. */
export function compilePattern(pattern: string): PatternMatcher | null {
  if (typeof pattern !== "string") return null;
  const chars = Array.from(pattern);
  if (chars.length > MAX_PATTERN_LENGTH) return null;
  let nfa: ReturnType<typeof build>;
  try {
    nfa = build(new Parser(chars).parse());
  } catch (e) {
    if (e instanceof Reject) return null;
    throw e;
  }
  const { states, start, accept } = nfa;
  return {
    test(value: string): boolean {
      const seen = new Int32Array(states.length).fill(-1);
      let gen = 0;
      const close = (s: number, into: number[]): void => {
        const stack = [s];
        while (stack.length > 0) {
          const x = stack.pop()!;
          if (seen[x] === gen) continue;
          seen[x] = gen;
          const st = states[x]!;
          if (st.kind === 1) stack.push(st.a, st.b);
          else into.push(x);
        }
      };
      let cur: number[] = [];
      close(start, cur);
      for (const ch of value) {
        const c = cp(ch);
        gen++;
        const nxt: number[] = [];
        for (const x of cur) {
          const st = states[x]!;
          if (st.kind === 0 && matches(st.set!, c)) close(st.a, nxt);
        }
        cur = nxt;
        if (cur.length === 0) return false;
      }
      return cur.includes(accept);
    },
  };
}

export function isSafePattern(pattern: unknown): boolean {
  return typeof pattern === "string" && compilePattern(pattern) !== null;
}
