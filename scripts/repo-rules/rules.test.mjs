/** Every rule has to report its bad examples and stay quiet on its good ones. */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { alreadyThere, compareWithBaseline, countFindings, memoryTree, mergeBaselines, runRules } from "./engine.mjs";
import rules from "./rules.mjs";

/** An example is the text of the file at `path`, or `[files, links]` for a rule that compares files. */
const cases = {
    "agents-md-without-claude-link": {
        bad: [[{ "apps/web/AGENTS.md": "# Web" }], [{ "apps/web/AGENTS.md": "# Web", "apps/web/CLAUDE.md": "a copy" }]],
        good: [[{ "apps/web/AGENTS.md": "# Web" }, { "apps/web/CLAUDE.md": "AGENTS.md" }], [{ ".agents/skills/x/AGENTS.md": "# Skill" }]],
    },
    "argument-cast-to-id": {
        bad: [
            `q.input({ fileId: v.string() }).query(({ args, ctx }) => ctx.db.get("files", args.fileId as Id<"files">));`,
            `q.input({ fileId: v.optional(v.string()) }).query(({ args }) => args.fileId as Id<"files">);`,
            `export const get = authQuery.input({ fileId: v.string() }).output(v.null()).query(async ({ args: input, ctx }) => ctx.db.get("files", input.fileId as Id<"files">));`,
        ],
        good: [
            `q.input({ fileId: v.id("files") }).query(({ args, ctx }) => ctx.db.get("files", args.fileId));`,
            `q.input({ fileId: v.string().max(128) }).query(({ args, ctx }) => ctx.db.get("files", args.fileId as Id<"files">));`,
            `q.input({ fileId: v.optional(v.string().max(128)) }).query(({ args }) => args.fileId as Id<"files">);`,
            `export const get = internalQuery.input({ fileId: v.string() }).query(({ args, ctx }) => ctx.db.get("files", args.fileId as Id<"files">));`,
            `const a = internalQuery.input({ fileId: v.string() }).query(() => 1); const b = q.input({ fileId: v.string().max(128) }).query(({ args }) => args.fileId as Id<"files">);`,
            `const f = (row) => row._id as Id<"files">;`,
            `const read = (args) => args.fileId as Id<"files">;`,
        ],
        path: "backend/lunora/a/b.ts",
    },
    "cached-rejection": {
        bad: [
            `let p; const get = (reset) => { if (reset) p = undefined; p ??= import("x"); return p.catch((error) => { throw error; }); };`,
            `let p; const get = () => { p ??= import("x").catch((error) => { throw error; }); return p; };`,
            `let p; const get = () => { p ??= import("x"); return p.catch((error) => { console.error(error); throw error; }); };`,
            `let p; const get = () => { p ??= import("x").then((m) => m.make()); return p; };`,
            `let opened; const get = async () => { opened ??= openHost(ctx); return await opened; };`,
        ],
        good: [
            `let p; const get = () => { p ??= import("x").catch(() => undefined); return p; };`,
            `let p; const get = async () => { p ??= await import("x"); return p; };`,
            `let p; const get = () => { p ??= import("x").catch((error) => { p = undefined; throw error; }); return p; };`,
            `let p; const get = async () => { p ??= import("x"); try { return await p; } catch (error) { p = undefined; throw error; } };`,
        ],
        path: "packages/a/src/b.ts",
    },
    "date-now-in-transaction": {
        bad: [
            `export const touch = internalMutation.mutation(async ({ ctx }) => { await ctx.db.patch("a", id, { updatedAt: Date.now() }); });`,
            `export const read = authQuery.query(async ({ ctx }) => ctx.db.a.findMany({ where: { expiresAt: { gt: new Date().getTime() } } }));`,
            `const settle = async (ctx: MutationCtx) => { await ctx.db.patch("a", id, { leaseUntil: Date.now() + LEASE_MS }); };`,
        ],
        good: [
            `export const touch = internalMutation.mutation(async ({ ctx }) => { await ctx.db.patch("a", id, { updatedAt: ctx.now }); });`,
            `export const run = internalAction.action(async ({ ctx }) => { const started = Date.now(); await ctx.runMutation(internal.a.b, { started }); });`,
            `const stamp = () => Date.now();`,
        ],
        path: "backend/lunora/a/b.ts",
    },
    "desktop-fetch-follows-redirects": {
        bad: [`await fetch(url, { body, method: "PATCH" });`, `await fetch(url);`],
        good: [`await fetch(url, { body, redirect: "error" });`, `await fetch(url, init);`],
        path: "apps/desktop/src/a.ts",
    },
    "detached-jsdoc": {
        bad: [
            `import a from "a";\n/** What f does. */\n/** What g does. */\nconst g = 1;`,
            `import a from "a";\n/** What f does. */\nexport { a };`,
            `import a from "a";\n/**\n * What f does.\n * @returns the count\n */\nconst LIMIT = 5;`,
        ],
        good: [
            `import a from "a";\n/** What g does. */\nconst g = 1;`,
            `import a from "a";\n/** @typedef {import("b").B} B */\n/** @typedef {import("b").C} C */\n`,
            `import a from "a";\n/** A section. */\n\n/** What g does. */\nconst g = 1;`,
            `import a from "a";\n/**\n * What f does.\n * @returns the count\n */\nconst f = memoize(() => 5);`,
        ],
        path: "packages/a/src/b.ts",
    },
    "endless-mutation-loop": {
        bad: [
            `internalMutation.mutation(async ({ ctx }) => { for (;;) { const { page } = await ctx.db.pins.findMany({ limit: 10 }); if (page.length === 0) break; } });`,
            `const drain = async (ctx: MutationCtx) => { while (true) { await ctx.db.patch("a", id, {}); } };`,
        ],
        good: [
            `internalMutation.mutation(async ({ ctx }) => { for (let round = 0; round < 5; round += 1) { await ctx.db.delete("a", id); } });`,
            `internalAction.action(async ({ ctx }) => { for (;;) { await ctx.runMutation(internal.a.b, {}); } });`,
        ],
        path: "backend/lunora/a/b.ts",
    },
    "enter-without-composition-check": {
        bad: [
            `const a = <Input onKeyDown={(e) => { if (e.key === "Enter") { save(); } }} />;`,
            `const onEnter = (e) => { if (e.key !== "Enter") { return; } add(); }; const a = <input onKeyDown={onEnter} />;`,
            `const a = <Textarea onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && send()} />;`,
        ],
        good: [
            `const a = <Input onKeyDown={(e) => { if (e.key === "Enter" && !isImeKey(e.nativeEvent)) { save(); } }} />;`,
            `const a = <Input onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { save(); } }} />;`,
            `const a = <Input onKeyDown={(e) => { if (e.key === "ArrowDown") { next(); } }} />;`,
            `const a = <button onKeyDown={(e) => { if (e.key === "Enter") { open(); } }} />;`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "error-without-status": {
        bad: [`throw new LunoraError("INVALID_ARGUMENT", "Unknown tool");`],
        good: [
            `throw new LunoraError("BAD_REQUEST", "Unknown tool");`,
            `throw new LunoraError("PLAN_LIMIT", "Not in this plan", { status: 402 });`,
            `controller.abort(new LunoraError("TIMEOUT", "Too slow"));`,
        ],
        path: "backend/lunora/a/b.ts",
    },
    "eslint-disable-without-reason": {
        bad: [`// eslint-disable-next-line no-await-in-loop\nawait run();`, `run(); // eslint-disable-line no-console`],
        good: [`// eslint-disable-next-line no-await-in-loop -- one paid call at a time\nawait run();`, `const text = "// eslint-disable-next-line x";`],
        path: "packages/a/src/b.ts",
    },
    "fetch-without-deadline": {
        bad: [`await fetch(url);`, `await globalThis.fetch(url, { method: "POST" });`],
        good: [
            `await fetch(url, { signal: AbortSignal.timeout(5000) });`,
            `await fetch(url, init);`,
            `await fetch(url, { ...init });`,
            `await fetch(request);`,
        ],
        path: "packages/a/src/b.ts",
    },
    "fire-event-for-user-input": {
        bad: [`fireEvent.click(screen.getByRole("button"));`, `fireEvent.change(input, { target: { value: "a" } });`],
        good: [`await user.click(screen.getByRole("button"));`, `fireEvent.scroll(list);`, `fireEvent.drop(zone, { dataTransfer });`],
        path: "apps/web/src/a.render.test.tsx",
    },
    "form-validator-returns-result": {
        bad: [
            `useAppForm({ validators: { onChange: ({ value }) => formSchema.safeParse(value) } });`,
            `useAppForm({ validators: { onSubmitAsync: async ({ value }) => { return await formSchema.safeParseAsync(value); } } });`,
            `useAppForm({ validators: { onChange: () => { return { data: {}, success: true }; } } });`,
            `useAppForm({ validators: { onChange: ({ value }) => { const result = formSchema.safeParse(value); return result.success ? undefined : result.error.issues[0]?.message; } } });`,
            `useAppForm({ validators: { onChange: ({ value }) => { const result = formSchema.safeParse(value); if (!result.success) { return result.error.flatten().fieldErrors; } return undefined; } } });`,
            `useAppForm({ validators: { onChange: ({ value }) => value.slug === slug ? undefined : t\`Slug does not match\` } });`,
            `useAppForm({ validators: { onChange: ({ value }) => { return { email: check(value) }; } } });`,
            `useAppForm({ validators: { onChange: ({ value }) => { return { ...check(value), success: true }; } } });`,
            `useAppForm({ validators: { onChange: ({ value }) => check(value) ?? "Required" } });`,
        ],
        good: [
            `useAppForm({ validators: { onChange: formSchema } });`,
            `useAppForm({ validators: { onChange: ({ value }) => { const issue = check(value); return issue?.message && { fields: { name: { message: issue.message } } }; } } });`,
            `useAppForm({ validators: { onSubmit: ({ value }) => (value.name ? undefined : { fields: { name: { message: "Name is required" } } }) } });`,
            `const a = <form.AppField name="slug" validators={{ onChange: ({ value }) => (value ? undefined : "Required") }} />;`,
            `useAppForm({ validators: { onChange: ({ value }) => { const bad = value.tags.filter((tag) => { return tagSchema.safeParse(tag); }); return bad[0]; } } });`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "global-lingui-instance": {
        bad: [
            `import { plural } from "@lingui/core/macro"; const a = <p>{plural(n, { one: "#", other: "#" })}</p>;`,
            `import { plural as count } from "@lingui/core/macro"; const a = \`(\${count(n, { one: "#", other: "#" })})\`;`,
            `import { plural } from "@lingui/core/macro"; const a = t\`Read\${more ? plural(n, { one: "#", other: "#" }) : ""}\`;`,
            `import { plural } from "@lingui/core/macro"; const a = t(plural(n, { one: "#", other: "#" }));`,
            `import { plural } from "@lingui/core/macro"; import { Trans } from "@lingui/react/macro"; const a = <Trans>Read {plural(n, { one: "#", other: "#" })}</Trans>;`,
            `import { select } from "@lingui/core/macro"; const words = { failing: select(kind, { a: "A", other: "B" }) };`,
            `import { selectOrdinal } from "@lingui/core/macro"; toast.success(selectOrdinal(n, { one: "#st", other: "#th" }));`,
            `import { t } from "@lingui/core/macro"; const a = () => t\`Email\`;`,
            `import { t } from "@lingui/core/macro"; const a = () => t({ message: "Email" });`,
            `import { i18n } from "@lingui/core"; import { msg } from "@lingui/core/macro"; const a = () => i18n._(msg\`Email\`);`,
        ],
        good: [
            `import { plural } from "@lingui/core/macro"; const a = t\`\${plural(n, { one: "#", other: "#" })}\`;`,
            `import { plural } from "@lingui/core/macro"; const a = t\`No conflicts, \${plural(n, { one: "#", other: "#" })} behind.\`;`,
            `import { msg, plural } from "@lingui/core/macro"; const a = msg({ message: plural(n, { one: "#", other: "#" }) });`,
            `import { plural } from "@lingui/core/macro"; const a = t({ message: \`Used \${plural(n, { one: "#", other: "#" })}\` });`,
            `import { msg as words, plural, select } from "@lingui/core/macro"; const a = words\`\${plural(n, { one: "#", other: select(k, { other: "b" }) })}\`;`,
            `import { plural } from "./english"; const a = plural(n, "file");`,
            `import { setupI18n } from "@lingui/core"; import type { I18n } from "@lingui/core"; const i18n = setupI18n();`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "host-matched-as-text": {
        bad: [`if (/^http:\\/\\/localhost/u.test(url)) {}`, `const LOCAL = /127\\.0\\.0\\.1/u; LOCAL.test(url);`, `url.startsWith("http://localhost");`],
        good: [`new URL(url).hostname === "localhost";`, `/^localhost$/u.test(host);`, `test("localhost", () => {});`],
        path: "packages/a/src/b.ts",
    },
    "leading-important-modifier": {
        bad: [
            `const a = <Handle className="!bg-muted-foreground !h-3" />;`,
            `const a = <p className={cn("flex", open && "hover:!opacity-100")} />;`,
            `const a = <p className="data-[variant=destructive]:*:[svg]:!text-destructive" />;`,
        ],
        good: [
            `const a = <Handle className="bg-muted-foreground! h-3!" />;`,
            `const a = <p className="hover:opacity-100! [&>div:first-child]:rounded!" />;`,
            `const a = <p className="[&[data-x!=y]]:hidden" />; const b = !open && "a";`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "live-region-mounted-with-its-message": {
        bad: [
            `const a = <div>{failed && <p role="status">Could not load.</p>}</div>;`,
            `const a = <div>{ready && stale && <p aria-live="polite">Out of date.</p>}</div>;`,
            `const a = <div>{failed ? <p role="status">Could not load.</p> : null}</div>;`,
            `const a = <div>{failed && <StatusMessage>Could not load.</StatusMessage>}</div>;`,
            `const a = <p className="text-xs empty:hidden" role="status">{message}</p>;`,
            `const a = <p aria-live="polite" className={cn("text-xs", "empty:hidden")}>{message}</p>;`,
            `const a = <p className={failed ? "text-destructive empty:hidden" : "text-muted-foreground empty:hidden"} role="status">{message}</p>;`,
            `const a = <StatusMessage className="text-xs empty:hidden">{message}</StatusMessage>;`,
        ],
        good: [
            `const a = <p role="status">{failed ? "Could not load." : null}</p>;`,
            `const a = <StatusMessage>{failed && "Could not load."}</StatusMessage>;`,
            `const a = <StatusMessage className="text-xs">{message}</StatusMessage>;`,
            `const a = <p className="text-xs empty:hidden" role="alert">{message}</p>;`,
            `const a = <div className="p-4 empty:hidden">{children}</div>;`,
            `const a = <div>{failed && <p role="alert">Could not load.</p>}</div>;`,
            `const a = <div>{failed && <div aria-live="assertive" role="alert">Could not load.</div>}</div>;`,
            `const a = <div role="status">{failed && <p>Could not load.</p>}</div>;`,
            `const a = <div aria-live="polite">{failed && <p role="status">Could not load.</p>}</div>;`,
            `const a = <div>{failed && <p aria-live="off">Quiet.</p>}</div>;`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "long-agents-md-item": {
        bad: [`# Chat\n\n- ${"a long story, ".repeat(120)}\n- short`],
        good: [`# Chat\n\n- short\n\n\`\`\`\n${"x".repeat(3000)}\n\`\`\`\n\n| a |\n| ${"y".repeat(2000)} |`],
        path: "backend/lunora/chat/AGENTS.md",
    },
    "loose-timestamp-bound": {
        bad: [
            `expect(row.deletingAt).toBeGreaterThan(0);`,
            `expect(stream?.beatAt).toBeGreaterThanOrEqual(1);`,
            `expect(body.issuedAt).toBeGreaterThanOrEqual(before);`,
        ],
        good: [`expect(row.deletingAt).toBe(NOW);`, `expect(result.recheckInMs).toBeGreaterThan(0);`, `expect(rows.length).toBeGreaterThan(0);`],
        path: "backend/lunora/a/b.test.ts",
    },
    "missing-rate-limit-tier": {
        bad: [[{ "backend/lunora/lib/rate-limiter.ts": `const LIMITS = {\n    "a/b:free": 1,\n};` }]],
        good: [[{ "backend/lunora/lib/rate-limiter.ts": `const LIMITS = {\n    "a/b:free": 1,\n    "a/b:premium": 2,\n    "admin/c": 3,\n};` }]],
    },
    "number-shown-with-to-fixed": {
        bad: [
            `const a = <span>{Math.abs(change).toFixed(2)}%</span>;`,
            `const a = <span>{t\`\${speed.toFixed(1)} tokens/s\`}</span>;`,
            `const a = <span>{units === "metric" ? \`\${(meters / 1000).toFixed(1)} km\` : "-"}</span>;`,
            `const a = <span>{values.map((value) => value.toFixed(2))}</span>;`,
        ],
        good: [
            `const a = <span>{formatFixed(change, i18n.locale, 2)}%</span>;`,
            `const a = <span>{(share * 100).toFixed(0)}%</span>;`,
            `const a = <rect rx={size.toFixed(2)} strokeWidth={size.toFixed(1)} width={size.toFixed(2)} x1={size.toFixed(2)} />; const label = value.toFixed(2);`,
            `const a = <button onClick={() => copy(value.toFixed(2))} />;`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "pipe-to-quiet-grep": {
        bad: [
            `run: |\n    if git diff --name-only "$BASE" | grep -qE '\\.rs$'; then echo rust; fi`,
            `run: |\n    cargo tree -p core \\\n        | grep -q keyring`,
            `run: git diff "$BASE" -- pnpm-lock.yaml | grep -q x`,
            `"run": "find . | grep -q x"`,
        ],
        good: [`run: |\n    changed=$(git diff --name-only "$BASE")\n    grep -q x <<<"$changed"`, `run: printf '%s' "$changed" | grep -q x`],
        path: ".github/workflows/a.yml",
    },
    "pixel-text-size": {
        bad: [
            `const a = <span className="text-muted-foreground text-[11px]" />;`,
            `const a = cn("sm:text-[12.5px]", on && "font-medium");`,
            `const PRE = \`[&_pre]:text-[10px]\`;`,
        ],
        good: [`const a = <span className="text-xs text-[0.85em] text-[length:var(--size)]" />;`, `const style = { fontSize: "11px" };`],
        path: "apps/web/src/a.tsx",
    },
    "private-plan-path": {
        bad: ["// See team/plans/neore/agent.md", "// It is in the plans-repo checkout"],
        good: ["// See the plan for the agent.", "// See docs/plans/neore-agent.md"],
        path: "packages/a/src/b.ts",
    },
    "private-value-in-markup": {
        bad: [
            `const a = <span>{user.email}</span>;`,
            `const a = <img alt={user.name || user.email} />;`,
            `const a = <p>{t\`Signed in as \${data.user.email}\`}</p>;`,
            `const name = grant.name ?? grant.email; const a = <Button aria-label={t\`Remove \${name}\`} />;`,
            `const a = users.map((user) => { const initials = user.email.slice(0, 2).toUpperCase(); return <Avatar>{initials}</Avatar>; });`,
            `const a = <ul>{setup.backupCodes.map((code) => <li key={code}>{code}</li>)}</ul>;`,
            `const a = <Input type="email" value={field.state.value} />;`,
            `const a = <Input type={byName ? "text" : "email"} value={field.state.value} />;`,
            `const share = () => { toast.info(t\`Invite link: \${inviteLink}\`); };`,
            `const a = hidesPersonalInfo && <span>{user.email}</span>;`,
            `const a = <p>{t\`Opened by \${issue.authorLogin}\`}</p>;`,
            `const a = <p>{issue.assignees.join(", ")}</p>;`,
            `const reviewers = (detail.reviewers ?? []).join(", "); const a = <p>{reviewers}</p>;`,
            `const a = <Chips value={edit.to.reviewers} />;`,
            `const a = <Chips describe={shownLogin} title={issue.authorLogin} />;`,
            `const a = hidesPersonalInfo ? <span>{user.email}</span> : null;`,
        ],
        good: [
            `const a = <Private label={t\`Email\`}>{user.email}</Private>;`,
            `const a = <PrivateField label={t\`Email\`} value={email}><Input type="email" value={email} /></PrivateField>;`,
            `const a = <img alt={user.name || standIn(user.email, t\`Hidden\`)} />;`,
            `const email = standIn(ownEmail, hidden); const a = <p>{t\`Signed in as \${email}\`}</p>;`,
            `const a = <span>{hidesPersonalInfo ? "" : user.email}{!hidesPersonalInfo && user.email}</span>;`,
            `const a = <p>{!hidesPersonalInfo && user.name && <span>{user.email}</span>}{hidesPersonalInfo ? null : <span>{user.email}</span>}</p>;`,
            `const a = <p>{t\`Opened by \${shownLogin(issue.authorLogin)}\`}<Approve authorLogin={issue.authorLogin} /></p>;`,
            `const a = <p>{issue.assignees.map((login) => shownLogin(login)).join(", ")}</p>;`,
            `const reviewers = (detail.reviewers ?? []).map((login) => shownLogin(login)).join(", "); const a = <p>{reviewers}</p>;`,
            `const a = <Chips describe={shownLogin} value={edit.to.reviewers} />;`,
            `const a = <p>{user.email && <Badge />}{email === "" ? null : <Badge />}{email.length}</p>;`,
            `const a = <CopyButton onClick={() => copy(inviteLink)} textToCopy={inviteLink} />;`,
            `const save = async () => { await invite({ email }); };`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "raw-control-character": {
        bad: [`const separator = "a\u0000b";`],
        good: [`const separator = "a\\u0000b";\r\n\tconst tab = 1;`],
        path: "packages/a/src/b.ts",
    },
    "raw-palette-class": {
        bad: [
            `const a = <span className="text-amber-600" />;`,
            `const a = cn(on && "data-[state=open]:hover:bg-gray-200/60");`,
            `const DOTS = { failed: "border-t-red-500" };`,
            `const a = \`\${size} dark:from-zinc-950\`;`,
        ],
        good: [
            `const a = <span className="text-warning-foreground bg-destructive/10 stroke-chart-2 text-white bg-black/30" />;`,
            `// Not text-red-500.\nconst a = "bg-spectrum-red";`,
        ],
        path: "packages/ui/src/a.tsx",
    },
    "real-delay-in-test": {
        bad: [`await new Promise((resolve) => { setTimeout(resolve, 50); });`, `await sleep(200);`],
        good: [`await new Promise((resolve) => { setTimeout(resolve, 0); });`, `vi.useFakeTimers(); await sleep(200);`, `await job.settled;`],
        path: "packages/a/src/b.test.ts",
    },
    "run-inside-transaction": {
        bad: [
            `internalMutation.mutation(async ({ ctx }) => { try { await ctx.runMutation(internal.a.b, {}); } catch (error) { log(error); } });`,
            `internalMutation.mutation(async ({ ctx }) => { await ctx.runMutation(internal.a.b, {}).catch(() => undefined); });`,
            `const drop = async (ctx: MutationCtx) => { try { await ctx.runMutation(internal.a.b, {}); } catch { return false; } return true; };`,
        ],
        good: [
            `internalMutation.mutation(async ({ ctx }) => { await ctx.runMutation(internal.a.b, {}); });`,
            `internalMutation.mutation(async ({ ctx }) => { try { await ctx.runQuery(internal.a.b, {}); } catch { return null; } });`,
            `internalQuery.query(async ({ ctx }) => await ctx.runQuery(internal.a.b, {}));`,
            `internalAction.action(async ({ ctx }) => { try { await ctx.runMutation(internal.a.b, {}); } catch { return null; } });`,
            `internalMutation.mutation(async ({ ctx }) => { try { await load(ctx.db); } catch { await ctx.runMutation(internal.a.b, {}); } });`,
            `internalMutation.mutation(async ({ ctx }) => { try { await ctx.runMutation(internal.a.b, {}); } finally { done(); } });`,
            `internalMutation.mutation(async ({ ctx }) => await listChildren(ctx.db));`,
        ],
        path: "backend/lunora/a/b.ts",
    },
    "rust-wait-without-deadline": {
        bad: ["fn run(child: Child) { let output = child.wait_with_output()?; }"],
        good: ["fn run(child: Child) { let output = wait_within(child, PATIENCE)?; }\n#[cfg(test)]\nmod tests { fn t(c: Child) { c.wait_with_output(); } }"],
        path: "packages/device-core/src/ssh.rs",
    },
    "sibling-elements-share-a-key": {
        bad: [
            `const a = <div>{ok && <Tasks key={threadId} />}<Composer key={threadId} /></div>;`,
            `const a = <div><Tasks key="a" />{ok ? <Composer key="a" /> : null}</div>;`,
        ],
        good: [
            `const a = <div>{ok && <Tasks key={\`tasks-\${threadId}\`} />}<Composer key={threadId} /></div>;`,
            `const a = <div>{worker ? <WorkerComposer key={threadId} /> : <Composer key={threadId} />}</div>;`,
            `const a = <div><Panel key={threadId} /><section><Composer key={threadId} /></section></div>;`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "slice-splits-surrogate-pair": {
        bad: [
            `const title = row.title.slice(0, MAX_TITLE_CHARS);`,
            `const body = issue.body.substring(0, BODY_MAX_CHARS);`,
            `const label = typeof value === "string" ? value.slice(0, SECRET_LABEL_MAX) : "";`,
        ],
        good: [
            `const title = cutText(row.title, MAX_TITLE_CHARS);`,
            `const first = rows.slice(0, MAX_PREVIEW_ROWS);`,
            `const ids = threadIds.slice(0, MAX_NAME_CHARS_PER_PAGE);`,
            `const head = digest.slice(0, 8);`,
            `const names = detail.labels.slice(0, LABELS_MAX).map((label) => label.name);`,
        ],
        path: "backend/lunora/a/b.ts",
    },
    "small-icon-button-without-coarse-area": {
        bad: [
            `const a = <Button aria-label="Edit" onClick={edit} size="icon-sm" variant="ghost" />;`,
            `const a = <Button className="size-6 shrink-0" size="icon-xs" />;`,
            `const a = <Button className={cn("opacity-0", open && "bg-accent")} size="icon-sm" />;`,
            `const a = <Button className="[@media(hover:hover)]:min-h-11" size="icon-sm" />;`,
        ],
        good: [
            `const a = <Button className="pointer-coarse:size-11" size="icon-sm" />;`,
            `const a = <Button className={cn("any-pointer-coarse:min-h-11 any-pointer-coarse:min-w-11", open && "bg-accent")} size="icon-xs" />;`,
            `const a = <Button className={TOUCH_TARGET} size="icon-sm" />;`,
            `const a = <Button className="[@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11" size="icon-sm" />;`,
            `const a = <Button size="icon" />; const b = <button size="icon-sm" />;`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "test-accepts-any-rejection": {
        bad: [`await expect(run()).rejects.toThrow();`, `const result = await run().then(() => "ok", () => "refused");`],
        good: [
            `await expect(run()).rejects.toThrow(/not allowed/);`,
            `await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });`,
            `await run().then(() => "ok", (error) => error.code);`,
        ],
        path: "packages/a/src/b.test.ts",
    },
    "test-timeout-override": {
        bad: [
            `it("reads a large chat", async () => { await run(); }, 30_000);`,
            `it("reads a large chat", { timeout: 60_000 }, async () => { await run(); });`,
        ],
        good: [`it("reads a large chat", async () => { await run(); });`, `describe("a", () => { it("b", () => {}); });`],
        path: "backend/lunora/a/b.test.ts",
    },
    "translate-template-from-argument": {
        bad: [
            `const label = (method, t) => { if (method === "email") { return t\`Email\`; } return method; };`,
            `const LABELS = { EMAIL: (t) => t\`Email\` };`,
            `const say = ({ error, t }) => error ?? t\`Request failed\`;`,
        ],
        good: [
            `const A = () => { const { t } = useLingui(); return items.map((item) => t\`Remove \${item}\`); };`,
            `const say = ({ error, t }) => t(messageOf(error));`,
            `import { t } from "@lingui/core/macro"; const a = () => t\`Email\`;`,
        ],
        path: "apps/web/src/a.tsx",
    },
    "unlisted-claim-scope": {
        bad: [
            [
                {
                    "backend/lunora/chat/scopes.ts": `export const CLAIM_SCOPE = "share-card";`,
                    "backend/lunora/chat/share.ts": `await claimOnce(ctx, CLAIM_SCOPE, key, 5);`,
                    "backend/lunora/lib/claim-once.ts": "/**\n * | `job` | `<id>` |\n */",
                },
            ],
        ],
        good: [
            [
                {
                    "backend/lunora/chat/share.ts": `await claimOnce(ctx, "job", key, 5); await claimOnce(ctx, scope, key, 5);`,
                    "backend/lunora/lib/claim-once.ts": "/**\n * | `job` | `<id>` |\n */",
                },
            ],
        ],
    },
    "unmasked-token-argument": {
        bad: [
            `q.input({ token: v.string().max(5) }).query(() => 1);`,
            `q.input({ linkToken: v.optional(v.string()) }).query(() => 1);`,
            `q.input({ answer: v.object({ replyToken: v.optional(v.string()) }) }).query(() => 1);`,
        ],
        good: [
            `q.input({ token: v.sensitive(v.string().max(5)) }).query(() => 1);`,
            `q.input({ answer: v.sensitive(v.object({ replyToken: v.optional(v.string()) })) }).query(() => 1);`,
            `q.input({ maxTokens: v.number() }).query(() => 1);`,
            `q.output(v.object({ token: v.string() }));`,
        ],
        path: "backend/lunora/a/b.ts",
    },
    "unpinned-base-image": {
        bad: [`FROM node:22-slim\nRUN true\n`, `FROM --platform=linux/amd64 rust:1-bookworm AS build\nFROM debian:bookworm-slim\n`],
        good: [`FROM node:22-slim@sha256:0123456789abcdef AS base\nFROM base AS app\nFROM scratch\n`, `ARG IMAGE\nFROM \${IMAGE}\n`],
        path: "services/a/Dockerfile",
    },
    "unpinned-pip-install": {
        bad: [`jobs:\n  x:\n    steps:\n      - run: pip install ruff\n`, `run: python3 -m pip install --quiet psutil ziglang\n`],
        good: [`run: pip install ruff==0.8.4\n`, `run: python3 -m pip install --require-hashes -r requirements.txt\n`, `run: pip install .\n`],
        path: ".github/workflows/a.yml",
    },
    "unrestored-stub": {
        bad: [
            `it("a", () => { vi.useFakeTimers(); run(); vi.useRealTimers(); });`,
            `it("a", () => { URL.createObjectURL = () => "blob:a"; run(); });`,
            `it("a", () => { globalThis.fetch = mock; run(); });`,
        ],
        good: [
            `afterEach(() => { vi.useRealTimers(); }); it("a", () => { vi.useFakeTimers(); run(); });`,
            `it("a", () => { vi.useFakeTimers(); try { run(); } finally { vi.useRealTimers(); } });`,
            `const original = URL.createObjectURL; URL.createObjectURL = () => "blob:a"; afterEach(() => { URL.createObjectURL = original; });`,
            `afterEach(() => { vi.unstubAllGlobals(); }); it("a", () => { vi.stubGlobal("fetch", mock); });`,
        ],
        path: "backend/lunora/a/b.test.ts",
    },
    "unserialized-settings-switch": {
        bad: ["const a = <Switch onCheckedChange={(on) => updateUserSettings.mutate({ on })} />;"],
        good: [
            "const a = <Switch onCheckedChange={(on) => updateLatest({ on })} />;",
            "const a = <Button onClick={() => updateUserSettings.mutate({ on: true })} />;",
        ],
        path: "apps/web/src/features/settings/a.tsx",
    },
};

const find = (id, path, example) => {
    const tree = typeof example === "string" ? memoryTree({ [path]: example }) : memoryTree(...example);

    return runRules(
        rules.filter((rule) => rule.id === id),
        tree,
    );
};

for (const { id } of rules) {
    test(id, () => {
        assert.ok(cases[id], "a rule needs examples");

        const { bad, good, path } = cases[id];

        for (const example of bad) {
            assert.notEqual(find(id, path, example).length, 0, `not reported: ${JSON.stringify(example)}`);
        }

        for (const example of good) {
            assert.deepEqual(find(id, path, example), [], `reported: ${JSON.stringify(example)}`);
        }
    });
}

test("a disable comment needs the rule and a reason", () => {
    const id = "detached-jsdoc";
    const { path } = cases[id];
    const source = (comment) => `import a from "a";\n${comment}\n/** One. */\n/** Two. */\nconst b = 1;`;

    assert.equal(find(id, path, source("// repo-rule-disable-next-line detached-jsdoc -- kept for the example")).length, 0);
    assert.equal(find(id, path, source("// repo-rule-disable-next-line detached-jsdoc")).length, 1);
    assert.equal(find(id, path, source('const help = "// repo-rule-disable-next-line detached-jsdoc -- not a comment";')).length, 1);
    assert.equal(find(id, path, source("// repo-rule-disable-next-line cached-rejection -- kept for the example")).length, 1);
});

test("the baseline allows what a file had, and no more", () => {
    const findings = [1, 2].map((line) => {
        return { line, message: "", path: "a.ts", rule: "r" };
    });

    assert.deepEqual(countFindings(findings), { r: { "a.ts": 2 } });
    assert.equal(compareWithBaseline(findings, { r: { "a.ts": 2 } }).excess.length, 0);
    assert.equal(compareWithBaseline(findings, { r: { "a.ts": 1 } }).excess.length, 2);
    assert.equal(compareWithBaseline(findings, {}).excess.length, 2);
    assert.deepEqual(compareWithBaseline([], { r: { "a.ts": 2 } }).lower, ["r a.ts"]);
});

test("a branch answers only for the findings it adds itself", () => {
    const caught = "await expect(run()).rejects.toThrow();\n";
    const path = "packages/a/src/b.test.ts";
    const other = "packages/a/src/c.test.ts";
    const target = memoryTree({ [path]: caught });
    const excessOf = (files) => {
        const findings = runRules(rules, memoryTree(files));
        const { excess } = compareWithBaseline(findings, {});

        return compareWithBaseline(findings, mergeBaselines({}, alreadyThere(rules, target, excess))).excess.map((finding) => finding.path);
    };

    assert.deepEqual(excessOf({ [path]: caught }), []);
    assert.deepEqual(excessOf({ [path]: caught + caught }), [path, path]);
    assert.deepEqual(excessOf({ [other]: caught, [path]: caught }), [other]);
});

test("a file the parser cannot read stops the check", () => {
    assert.throws(() => find("detached-jsdoc", cases["detached-jsdoc"].path, "const = ;"));
});

test("every private path in a file is reported", () => {
    assert.equal(find("private-plan-path", "docs/a.md", "team/plans/neore/one.md\nteam/plans/neore/two.md").length, 2);
});

test("a compiled message catalog is not ours to comment", () => {
    const banner = "/*eslint-disable*/module.exports={messages:{}};";

    assert.equal(find("eslint-disable-without-reason", "apps/web/src/locales/en/messages.js", banner).length, 0);
    assert.equal(find("eslint-disable-without-reason", "apps/web/src/locales/en/messages.ts", banner).length, 0);
    assert.equal(find("eslint-disable-without-reason", "apps/web/src/other/messages.js", banner).length, 1);
});
