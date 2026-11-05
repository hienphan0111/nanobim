# Intake brief: deterministic model rules on a snapshot (P3 baseline)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
f75 lets the user read a snapshot of a Revit model on the **Model check** page. No rule runs on it yet. This feature adds:
1. a **deterministic rule engine** in `packages/check-core` (R2-MODEL-02), with five rule kinds:
   - required parameter;
   - allowed enum;
   - bounded pattern;
   - unique within the snapshot;
   - conditional (a rule with an applicability condition).
2. a small built-in **baseline ruleset**;
3. a **"Kiểm tra theo quy tắc"** (check against rules) section on the Model check page. It runs the ruleset locally on the finished snapshot and shows the result per rule plus the failing elements, with honest coverage.

This is the first rule result the owner can see on a real model. Check-run jobs on the server (R2-MODEL-03), triage and creating issues from findings (R2-MODEL-04), and stale/compare (R2-MODEL-06) come later.

PRD:
- `09_Kiem_tra_mo_hinh_va_review.md` § ReviewRun và kết quả:
  - rule results are `PASS`/`FAIL`/`NOT_APPLICABLE`/`NOT_EVALUATED`;
  - "không lấy “0 findings” làm PASS khi mọi rule NOT_EVALUATED" (zero findings is not a pass when every rule is not evaluated);
  - coverage keeps expected/read/evaluated/unsupported/failed separate and never mixes denominators;
  - the P3 rule baseline is required parameter, allowed enum, bounded regex, unique by scoped key and conditional implication;
  - a RuleVersion has applicability, input fields, severity, message and test fixtures, with **no arbitrary eval**;
  - timeout and regex budgets are mandatory.
- `19_Requirements.md` § R2-MODEL-02: a golden fixture gives the right PASS/FAIL/NOT_APPLICABLE/NOT_EVALUATED, and a rule with missing data or a timeout never becomes PASS (fixture `F-RVT-RULES`).
- `19_Requirements.md` § R2-MODEL-04, case "Kết quả mẫu không bị trình bày là kết quả MCP hiện hành": sample results are never presented as current MCP results. Here the result must say it is a local, unsaved check of one snapshot.
- `06_Revit_MCP_va_thao_tac.md` § State model: `PARTIAL` never poses as complete.

Contracts: `snapshot-page.json` (element shape: `uniqueId`, `documentKey`, `linkInstancePath`, `parameters[{parameterIdentity, value, unit?}]`) and `snapshot-request.json` (field identity format). Read `packages/check-core/src/triage.ts` for `FINDING_STATUSES` and `FINDING_SEVERITIES`, and reuse them.

**No contract changes in this feature.** No `docs/prd/**` edits are needed; the golden fixture lives in the package.

## Facts the design relies on (verified in code)
- Snapshot elements carry **no category**. Applicability can only use parameter values.
- `RevitSnapshotReader.cs` **omits** a parameter the element does not have. A parameter that exists but has no value is sent as `value: null`.
- Values are typed: `string`, `number` (Integer storage stays a number, Yes/No included; Double is converted with `unit`), `boolean` or `null`.
- The f75 `snapshot-controller.ts` view `DONE {state, coverage, epochStart, epochEnd, elements}` holds the elements in memory. `ModelCheckPage` keeps the fields that were run (`ranFields`).

## Decisions (taken for this intake; confirm or edit before running)
1. **Home: extend `packages/check-core`** with `src/rules/`, exported from `src/index.ts`. Do not create a new package. `apps/desktop/package.json` gains `"@mach-bim/check-core": "*"`, and `package-lock.json` is updated by `npm install`.
2. **RuleVersion shape** (TypeScript types in `check-core`, not a contract):
   ```ts
   type FieldId = string; // builtin:<NAME> | shared:<lowercase guid>, same regexes as snapshot-form.ts
   type Predicate =
     | { field: FieldId; op: "EQUALS"; value: string }
     | { field: FieldId; op: "IN"; values: readonly string[] }   // 1..200
     | { field: FieldId; op: "NOT_EMPTY" }
     | { field: FieldId; op: "EMPTY" };
   type Check =
     | { kind: "REQUIRED"; field: FieldId }
     | { kind: "ENUM"; field: FieldId; allowed: readonly string[] }        // 1..200, exact match
     | { kind: "PATTERN"; field: FieldId; pattern: string }                // bounded subset, decision 4
     | { kind: "UNIQUE"; field: FieldId };
   interface RuleVersion {
     ruleId: string;          // ^[a-z0-9][a-z0-9-]{0,63}$
     version: number;         // integer >= 1
     title: string; message: string;
     severity: FindingSeverity;
     when?: readonly Predicate[]; // all-of, max 5; this is the "conditional implication"
     check: Check;
   }
   interface Ruleset { rulesetId: string; version: number; title: string; rules: readonly RuleVersion[] } // 1..100 rules, unique ruleId
   ```
   `validateRuleset(ruleset)` returns `{ok: true} | {ok: false, errors: {ruleId, path, code}[]}`. It covers:
   - the field format;
   - the bounds above;
   - duplicate `ruleId`;
   - the pattern grammar.
3. **Evaluation:** `evaluateRuleset(ruleset, input, opts)` is a pure, synchronous function.
   - **Input:** `{snapshotState: "COMPLETE"|"PARTIAL", fields: readonly FieldId[], coverage, elements}`.
   - **Options:** `{now: () => number, budgetMs = 2000}`.
   - **Output:**
     - one result row per (rule, element): `{ruleId, ruleVersion, uniqueId, documentKey, status, severity, actual, expected, reason?, relatedUniqueIds?}`;
     - a per-rule summary with the count per status;
     - a run-level `{status: "COMPLETE"|"PARTIAL", reasons[]}`.

   **Value rules:**
   - **"Empty"** means `null`, or a string that is `""` after trim.
   - **`actual`** is the raw value, or the marker `{absent: true}` when the parameter is omitted.
   - **`expected`** is a short structured description, e.g. `{kind: "ENUM", allowed}`.

   **Per element, in this order** (the first that applies decides):
   1. The rule is invalid per `validateRuleset` → `NOT_EVALUATED`, reason `RULE_INVALID`, for every element. An invalid rule never yields PASS, and the other rules still run.
   2. A field the rule reads (`check.field` or any `when` field) is not in `input.fields` → `NOT_EVALUATED`, reason `FIELD_NOT_IN_SNAPSHOT`. This is the "missing dependency".
   3. The budget is exceeded → this and every remaining row is `NOT_EVALUATED`, reason `TIMEOUT`, and the run is `PARTIAL`. The clock is checked before each element.
   4. Applicability: a `when` predicate is false → `NOT_APPLICABLE`, reason `CONDITION_FALSE`. A predicate on an absent parameter is false. `EQUALS`/`IN` compare strings only; a non-string value makes them false.
   5. `check.field` is absent on the element → `NOT_APPLICABLE`, reason `PARAMETER_ABSENT`.
   6. **REQUIRED:** empty → `FAIL`, otherwise `PASS`. Numbers and booleans count as non-empty.
   7. **ENUM / PATTERN:**
      - an empty value → `NOT_APPLICABLE`, reason `EMPTY_VALUE` (REQUIRED covers emptiness);
      - a non-string value → `NOT_EVALUATED`, reason `UNSUPPORTED_VALUE_TYPE`;
      - a string longer than 256 characters → `NOT_EVALUATED`, reason `VALUE_TOO_LONG`;
      - otherwise exact match → `PASS`, else `FAIL`.
   8. **UNIQUE:**
      - **Key:** `documentKey` + `linkInstancePath.join("/")` + the trimmed string value.
      - **Skipped:** empty values → `NOT_APPLICABLE` (`EMPTY_VALUE`); non-strings → `NOT_EVALUATED` (`UNSUPPORTED_VALUE_TYPE`).
      - **Duplicates:** every element in a group of 2 or more is `FAIL`, with `relatedUniqueIds` holding the others (at most 20).
      - **Singletons:** `PASS` only when `snapshotState === "COMPLETE"`. In a `PARTIAL` snapshot a singleton is `NOT_EVALUATED`, reason `PARTIAL_SCOPE`, because a duplicate may be among the unread elements; a found duplicate stays `FAIL`.

   **Run status:**
   - `PARTIAL` when the snapshot is `PARTIAL` (reason `SNAPSHOT_PARTIAL`) or on a timeout (`TIMEOUT`); otherwise `COMPLETE`.
   - Element coverage is passed through from the snapshot. The rule coverage is `{rules, evaluatedRows, notEvaluatedRows}`, and the two denominators are never mixed.
   - Rows are ordered by rule order, then element order. Ten thousand elements and 100 rules must finish under the default budget on a dev machine. The perf test uses an injected clock, never wall time.
4. **Bounded pattern.** The pattern is a string matched fully (implicitly `^(?:…)$`, with the `u` flag) and validated against a safe subset before use.
   - **Length:** at most 200 characters.
   - **Allowed:**
     - literals;
     - escapes `\d \w \s \. \- \/ \\ \( \) \[ \] \{ \} \* \+ \? \|`;
     - `.` and character classes `[...]` (ranges allowed, no nested classes);
     - non-capturing or plain groups `( … )` with `|`;
     - quantifiers `? * + {n} {n,} {n,m}` (n, m ≤ 100) **only directly after a literal, escape, `.` or class**.
   - **Rejected:**
     - a quantifier after `)` (this rules out nested quantifiers);
     - backreferences;
     - lookarounds;
     - `^`/`$` inside the pattern;
     - more than 10 quantifiers.

   An invalid pattern is reported by `validateRuleset` with code `PATTERN_UNSAFE`. Add `// shortcut: a subset grammar plus 256-char values stands in for a regex engine with step limits; revisit if rule authors need groups with quantifiers.`
5. **Golden fixture `F-RVT-RULES`** in `packages/check-core/src/rules/fixtures/`. It is a JSON ruleset plus a snapshot-shaped input and the expected per-row statuses and reasons. It covers:
   - every kind;
   - a `when` true and a `when` false;
   - an absent parameter;
   - `null` and `""`;
   - a non-string value;
   - a value that is too long;
   - a field not in the snapshot;
   - an invalid rule;
   - a duplicate pair;
   - a `PARTIAL` singleton;
   - a timeout.

   One test runs the evaluator over the fixture and deep-equals the expected statuses and reasons.
6. **Baseline ruleset** in the renderer, `apps/desktop/src/renderer/pages/model-rules-baseline.ts`. It is `rulesetId "co-ban"` (basic), `version 1`, title "Bộ quy tắc cơ bản" (basic ruleset), and holds three rules over the f75 default fields:
   - `mark-bat-buoc` (Mark is required): REQUIRED `builtin:ALL_MODEL_MARK`, HIGH. Title "Mark không được để trống" (Mark must not be empty).
   - `mark-khong-trung` (Mark is not duplicated): UNIQUE `builtin:ALL_MODEL_MARK`, HIGH. Title "Mark không được trùng" (Mark must not repeat).
   - `mark-dinh-dang` (Mark format): PATTERN `builtin:ALL_MODEL_MARK`, pattern `[A-Z]{1,4}-\d{1,4}`, MEDIUM. Title "Mark theo dạng ABC-123" (Mark follows the ABC-123 form).

   A test asserts `validateRuleset(BASELINE).ok`. The ruleset is not editable in the UI.
7. **UI: "Kiểm tra theo quy tắc" section** on `ModelCheckPage`, under the snapshot result. It is shown only when the snapshot view is `DONE` with `COMPLETE` or `PARTIAL`.
   - **Summary line:** the ruleset title and version plus the rule count. The rule titles are in a `<details>` element.
   - **"Kiểm tra" button** (check):
     - it runs `evaluateRuleset` on the current `DONE` elements with `ranFields`;
     - it never runs automatically when a snapshot finishes or a model is picked (09: "Chọn model không tự chạy check", picking a model does not run a check);
     - it is disabled while a snapshot is running.
   - **Result banner** (messages in a new `model-rules-messages.ts`, Vietnamese, house tone):
     - **always:** "Kết quả kiểm tra cục bộ trên snapshot lúc {HH:mm}, chưa được lưu." (a local check on the snapshot taken at {HH:mm}, not saved);
     - **if the run is `PARTIAL`:** "Kết quả chưa đầy đủ: {lý do}." (the result is incomplete: {reason}), with one text per reason;
     - **if no row was evaluated:** "Chưa đánh giá được quy tắc nào. Kiểm tra các field đã đọc." (no rule could be evaluated; check the fields that were read). This replaces any "đạt" (passed) wording, so zero failures is never presented as a pass.
     - Otherwise, when no row is `FAIL`: "Không phát hiện lỗi trong {evaluated} lượt kiểm tra." (no violations found in {evaluated} checks). Never use "Đạt toàn bộ" (all passed).
   - **Per-rule table:** rule title, severity text, and the PASS / FAIL / NOT_APPLICABLE / NOT_EVALUATED counts with Vietnamese headers ("Đạt" passed, "Lỗi" failed, "Không áp dụng" not applicable, "Chưa đánh giá" not evaluated). It is a semantic `<table>` with `<caption>`.
   - **Failing rows table:** only `FAIL` rows, client-side paged at 100. Columns:
     - rule title;
     - UniqueId, truncated as in f75;
     - actual value (`—` for null, "Không có tham số" (no such parameter) for absent);
     - expected (a readable sentence per check kind);
     - related UniqueIds for UNIQUE.

     A rule filter `<select>` lists "Tất cả" (all) plus each rule.
   - **Invalidation:** the result is cleared when the snapshot view changes (a new run, a model change, a project change). Results never outlive the snapshot they were computed from.
   - **Accessibility:** a live region announces once per finished check, status is never shown by colour alone, and every control has a label.
8. **No persistence, export, issues or AI.** Results live in memory only. Add `// shortcut: local-only rule results; server check runs (R2-MODEL-03) and triage (R2-MODEL-04) replace this.`
9. **Out of scope:**
   - rule authoring UI and ruleset storage or versions on the server;
   - category- or level-based applicability (snapshots carry no category);
   - numeric range or unit-aware rules;
   - linked models;
   - the `startCheck`/`listFindings` API;
   - creating issues from findings;
   - stale/compare;
   - any agent, add-in, main or contract change.

## Suggested issues
1. **Rule types and `validateRuleset`** in `check-core` (`src/rules/types.ts`, `validate.ts`), including the bounded-pattern grammar. Tests:
   - each bound;
   - field format;
   - duplicate ruleId;
   - each accepted and rejected pattern construct: a quantified group, a backref, a lookaround, an inner anchor, 11 quantifiers and a 201-character pattern.

   Independent.
2. **`evaluateRuleset` for REQUIRED, ENUM and PATTERN, plus `when`, missing dependency, value types, invalid rule and the budget**, as `src/rules/evaluate.ts`. Tests for each step of decision 3 in order, with the TIMEOUT case on an injected clock. Depends on 1.
3. **UNIQUE, run status and the summary**, including the PARTIAL singleton rule and the 20-cap on `relatedUniqueIds`. Also a perf test of 10 000 elements × 100 rules on the injected clock, asserting no TIMEOUT when the clock does not advance. Depends on 2.
4. **Golden fixture `F-RVT-RULES`** with its test (decision 5). Depends on 3.
5. **Baseline ruleset and `model-rules-messages.ts`**, plus the `apps/desktop` dependency on `@mach-bim/check-core`. Tests: the baseline is valid; every reason, status and severity has a message; the messages contain no "đạt toàn bộ" wording. Depends on 1.
6. **"Kiểm tra theo quy tắc" section** on `ModelCheckPage` (decision 7). Tests (vitest + Testing Library):
   - hidden unless `DONE` `COMPLETE`/`PARTIAL`;
   - no automatic run;
   - the button disabled while reading;
   - the local/unsaved banner;
   - the PARTIAL reason;
   - the all-not-evaluated wording;
   - the per-rule counts;
   - failing rows paged with 250 failures giving 3 pages;
   - the rule filter;
   - the result cleared on a new snapshot or a model change;
   - the live region announces once.

   Depends on 3 and 5.
7. **README:** extend the `revit-addin/README.md` section from #464 with "Kiểm tra theo quy tắc" (check against rules):
   - give three elements Marks `A-1`, `A-1` and `abc`, and leave one blank;
   - snapshot them, then press "Kiểm tra";
   - expect the duplicate, the format failure and the empty-Mark failure.

   Depends on 6.
