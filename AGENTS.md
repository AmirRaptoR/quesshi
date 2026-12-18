# Agent guide for Quesshi

Read this before you change anything. Follow every **must** and **never** literally.

## What it is

One Bun process: Elysia (HTTP and WebSocket) in `server/`, features in `features/`, the Preact
client in `client/`, SQLite through `bun:sqlite`. Read [docs/design.md](docs/design.md) for the
model and [docs/operations.md](docs/operations.md) for running it.

## Commands

| Purpose | Command |
| --- | --- |
| Tests and typecheck | `bun run check` |
| Tests with coverage, then the quality gate (what CI runs) | `bun run test --coverage --coverage-reporter=lcov && bun run quality` |
| One test file | `bun test server/core/rooms.test.ts` |
| Browser tests (first `bunx playwright install chromium`) | `bun run e2e` (one spec: `bun run e2e e2e/phone.spec.ts`) |
| Build the client | `bun run build` |
| Run locally | `QUESSHI_SECRET=dev bun run dev` |
| Live load test | `bun scripts/bench-live.ts [players] [games] [questions]` |

`bun run check` must pass before you push. Then commit and run the quality gate: it measures the
committed change against `origin/main` (`--base <revision>` for another base) and writes
`quality-report.json`. A changed function stays within the limits in `scripts/quality/limits.json`
(one already over a limit on main may not get worse), at least that share of the changed executable
lines is covered and total coverage does not drop below main's, the import rules below hold, and no
change adds a lint, type or coverage suppression or narrows a tool's scope. Fix what it reports;
never raise a limit or add a suppression to pass it. It needs `uv` on the `PATH` for Lizard.

## Layout

| Path | Contents |
| --- | --- |
| `server/core/` | Identity, admin, questions, rooms (lobbies and live delivery), sessions, migrations. |
| `server/app.ts` | Builds the app from the core and the listed features. |
| `features/<name>/` | One feature: its routes, kinds, formats, game actors, migrations and `client/`. |
| `features/index.ts`, `client/features.ts` | The hand-written lists that enable features. |
| `client/` | The core client: shell, router, sign-in, play hub, join, settings, admin. |
| `tests/support/` | `testApp` (the whole app on a temporary database with a fake clock), fixtures. |

## Rules

1. **The core never imports a feature; a feature never imports another.** If two features need
   each other, they become one. `tests/architecture.test.ts` enforces this.
2. **SQL only in `*.store.ts` files.** Elysia only in route files.
3. **Migrations are forward-only.** Add a new numbered file; never edit one that has shipped.
4. **Formats and kinds are pure:** no database, clock or network. Time arrives with each event.
5. **A game is written by its own actor only,** one command at a time; database transactions are
   synchronous with no `await` inside.
6. **Broadcasts stay small:** they go to every phone on every change, so they carry only what
   changes often (see `broadcastView`). A phone's first view and a read carry everything.
7. **A running game must survive a restart:** a game handle's `snapshot()` saves its whole state,
   and its room type's `resume()` rebuilds it.
8. **Keep today's UI:** reuse the classes in `client/public/css/app.css` and the translation keys
   in `client/public/i18n/`; render user text as text, never as HTML.

## Tests

- Write the test first. Test behaviour through the public interface; never reach private members.
- Fake only the edges: the clock and scheduler (`tests/support/time.ts`), mail, Google.
- No slow tests: no real waiting or sleeps; a timeout is only a hang guard.
- Browser tests live in `e2e/<name>.spec.ts` (Playwright, 360×740, Persian and English). Import `test` from `e2e/fixtures.ts`: it gives each test its own seeded app and helpers to sign in. **Every new screen gets a phone-width check there** (`expectNoHorizontalOverflow` in `e2e/overflow.ts`). They are not part of `bun run check`; CI's `e2e` job and the Release workflow run them.
- Ask whether a test adds value before adding it; one assertion per listed case.

## Style

TypeScript strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), no `any`, named
exports, `node:` imports. Comments explain why, in full sentences. Do only what is needed now.
This repository is public: never commit a real hostname, address, personal path or secret.
