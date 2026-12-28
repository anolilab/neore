# TESTING — WHAT TO TEST AND HOW

Rules for agents writing tests and for review bots reviewing them. Change this file and the bot instructions in
`.coderabbit.yaml` together.

## What to test

- Test behaviour that can break: authorization and locked-thread guards, organization scoping, erasure and export,
  persistence and migrations, queues, schedules and resumes, races, external-format parsing, billing and claim-once
  paths, read-budget limits (test past 25 rows before claiming a read is complete, see `backend/AGENTS.md`).
- A bug fix starts with the fewest tests that fail on `main` for that reason, then the fix.
- Extend before you add: when an existing test or table covers the behaviour, add a row or an assertion there. Write a
  new test only when no case fits.
- Test at one layer: the lowest one that fails on `main`. Do not repeat the case in a wrapper, at each call site, or in
  web and mobile copies of the same logic.
- Do not test types, constants, re-exports, generated code (`_generated/**`, locale catalogs) or a library's own
  behaviour.

## How

- Cross-shard behaviour of code that calls `callOnShard` shows only in e2e: `lunoraTest` gives each shard its own rows
  (`t.forShard(key)`, the `shardKey` option) and shares the `.global()` tables on a D1-like database of its own, but our
  setup (`backend/test/setup-harness.ts`) runs `callOnShard` on the current shard (`backend/lunora/AGENTS.md`;
  anolilab/lunora#2154). A `.global()` write is outside the shard's transaction, as deployed: a mutation that throws
  leaves its D1 rows behind. A delete or patch of such a row reads it first, two statements, which `test/db-cost.ts`
  measures as they are; call `warmGlobalDb` before `measureDb`, so the database's one-off setup is not counted.
- Time: fake timers and an injected clock, never a real wait or a wall-clock comparison. A test that crosses an hour or
  day boundary pins the clock.
- No per-test timeout and no `retry`. A flaky test is fixed, not retried or skipped without a written reason.
- Web components: `*.render.test.tsx` with Testing Library; assert what the user sees and does (roles, names, keyboard),
  not implementation details.
- Drive a component as a person does: `const user = userEvent.setup()`, then `user.click`, `user.type`, `user.keyboard`,
  `user.tab`. It sends the pointer, focus and key events a browser sends and does nothing on a disabled element, so a broken
  focus order or a covered button fails the test. `fireEvent` is only for what user-event cannot send: `scroll`, `load`,
  drag and drop, single pointer moves, and `change` on a range or colour input. A `scripts/repo-rules` check stops new
  uses; change old ones when you edit the test.
- user-event with fake timers: use `vi.useFakeTimers({ shouldAdvanceTime: true })` and
  `userEvent.setup({ advanceTimers: vi.advanceTimersByTime })`. user-event waits on a timer between its steps, and
  Testing Library waits on one after each call; both are faked too, so without these the test hangs until its limit.
  With `shouldAdvanceTime` real time moves the fake clock, so a test that asserts an exact time or a deadline to the
  millisecond must not use it: stub `jest` for Testing Library instead
  (`vi.stubGlobal("jest", { advanceTimersByTime: (ms) => vi.advanceTimersByTime(ms) })`, undone with
  `vi.unstubAllGlobals()`) and set up with `userEvent.setup({ delay: null })`.
- A real click moves focus and gives the promises its handlers started time to settle; `fireEvent.click` does neither.
  When a test needs a call still open (a pending state to look at), hold its promise open yourself. When a test needs
  the click to leave focus where it is, as a screen reader's virtual cursor does, keep `fireEvent.click` with a
  `repo-rule-disable-next-line fire-event-for-user-input` and the reason.
- Mobile: test the pure rules directly; inject a store or a platform module rather than mocking native modules
  globally.
- CI splits every project's unit tests into three shards by recorded time (`scripts/vitest/time-sharding.ts`). A project
  with a `test:coverage` target spreads `timeSharding(import.meta.url)` into `test`, or every shard runs all its files.
  `apps/cli` does not: it has no `test:coverage` target, and its tests run in about 15 seconds, most of them those that
  run the program on a pseudo-terminal (`docs/agents/cli-terminal-ui.md`). Each test file must
  pass alone: a shard can hold any subset.
- An e2e shard failing with "config.webServer was not able to start" after "JavaScript heap out of memory" is the
  backend's `lunora dev` startup (in-process codegen, ~4.0 GB live heap on 2026-11-21), not the PR's tests. The
  "Run e2e tests" step sets `NODE_OPTIONS=--max-old-space-size=6144`. If it hits that limit, measure the heap on main
  before raising it again.

## For reviewers

Ask only for fewer or smaller tests, or for the one missing test of a behaviour listed under "What to test". Do not ask
for more coverage in general, for snapshot tests, or for tests of code this pull request does not change.
