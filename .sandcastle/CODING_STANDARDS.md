# Coding Standards

The reviewer agent loads this file via `@.sandcastle/CODING_STANDARDS.md`. Keep
it short and concrete: every line here is enforced on every branch, and costs
tokens on every review. Replace the defaults below with your project's rules.

## Style

- Follow the formatter and linter configured in the repository; never fight them with inline disables.
- Names say what things are: `camelCase` for values and functions, `PascalCase` for types and classes, `SCREAMING_SNAKE_CASE` only for true constants.
- Prefer named exports. One concept per module; keep files under a few hundred lines.
- Explicit beats clever: no nested ternaries, no implicit type coercion, no magic numbers without a named constant.
- Comments explain *why*, not *what*. Delete commented-out code.

## Types & errors

- No `any`, no `@ts-ignore`, no unsafe casts to silence the compiler. Narrow at the boundary and keep the core typed.
- Validate external input (HTTP bodies, env vars, files, CLI args) at the edge; trust it afterwards.
- Fail loudly with specific error messages. Never swallow an error without logging or re-throwing.

## Testing

- Every behaviour change ships with a test that fails without the change.
- Test names describe the expected behaviour in plain language.
- Unit-test logic; integration-test boundaries (DB, HTTP, filesystem). No network calls in unit tests.
- Never delete, skip, or weaken a test to make a build green.

## Architecture

- Single responsibility per module; depend on interfaces, not concrete implementations, at seams.
- Keep side effects (I/O, time, randomness) at the edges so the core stays pure and testable.
- Do not introduce new dependencies without a one-line justification in the commit body.

## Security

- No secrets in code, tests, fixtures, or logs. Read them from the environment.
- Parameterise queries and shell commands; never build them by string concatenation from user input.
- Validate and normalise paths before touching the filesystem.

## Git

- Conventional Commits with the issue as scope: `feat(#42): ...`, `fix(#42): ...`.
- Small commits that each pass the quality gate.
- Nothing under `.sandcastle/` is ever modified by an agent.
