/**
 * The `neore` commands. Each takes the parsed command and a `Context` holding
 * everything with a side effect (I/O, fetch, the config path), so tests drive
 * them without a terminal or a network.
 */
import { basename, extname } from "node:path";

// `@neore/ai` is a devDependency on purpose: packem bundles it, so `dist` runs on Node alone (no workspace package at run time).
import type { OrganizationPolicy, PolicyListWarning } from "@neore/ai/organization-policy";
// eslint-disable-next-line import/no-extraneous-dependencies
import {
    CLAUDE_PROVIDER,
    EMBEDDING_MODEL_ID,
    parseOrganizationPolicyForSave,
    policyListWarnings,
    RERANK_MODEL_ID,
    WORKERS_AI_PROVIDER,
} from "@neore/ai/organization-policy";

import type { Flags, ParsedCommand } from "./args";
import { checkFlags, effortFlag, limitFlag, requireArgument, scopeFlags, UsageError, waitAfterRunFlag } from "./args";
import { ApiError, hintFor, NeoreClient, stripTrailingSlashes } from "./client";
import type { CodeHost } from "./code/process";
import { deleteConfig, insecurePermissions, readConfig, resolveCredentials, writeConfig } from "./config";
import { assertSecureBaseUrl, formatUserCode, pollForKey, REQUEST_TIMEOUT_MS, requestDeviceCode, revokeIssuedKey } from "./device-login";
import type { ReadLineOptions } from "./read-line";
import type { Io } from "./render";
import { formatDate, formatTable, oneLine, paint, printJson, renderStream, shouldUseColor } from "./render";

export interface Context {
    /** Starting a local agent and taking over Ctrl-C, for `neore code`. */
    code: CodeHost;
    configFile: string;
    fetch: typeof fetch;
    /** What this machine calls itself; sent with a sign-in code so the person approving can recognise it. */
    hostname: string;
    io: Io;
    /** Epoch ms; injected so the sign-in poll runs without real time in tests. */
    now: () => number;
    readFile: (path: string) => Promise<Uint8Array>;
    /** One line of user input, or `null` at EOF, at Ctrl-C and when `options.signal` aborts. */
    readLine: (prompt: string, options?: ReadLineOptions) => Promise<string | null>;
    /** All of stdin, when it is piped; `null` when it is a terminal. */
    readStdin: () => Promise<string | null>;
    sleep: (ms: number) => Promise<void>;
    stdinIsTTY: boolean;
}

interface Page<T> {
    data: T[];
    nextCursor: string | null;
}

interface Thread {
    createdAt: number;
    id: string;
    model: string | null;
    title: string | null;
    updatedAt: number | null;
}

interface Message {
    createdAt: number;
    id: string;
    role: string;
    text: string;
}

interface ChatStarted {
    messageId: string;
    streamToken: string;
    threadId: string;
}

interface ChatCompleted {
    /** With `status: "waiting_on_person"`: the approval or question only a person can answer, in the app. */
    pendingRequest?: { question?: string; toolName?: string };
    status: string;
    text: string;
    threadId: string;
}

export const clientFor = async (context: Context, flags: Flags): Promise<NeoreClient> => {
    const file = await readConfig(context.configFile);
    const credentials = resolveCredentials(file, context.io.env);
    const apiKey = flags["api-key"] ?? credentials.apiKey;
    const apiUrl = flags["api-url"] ?? credentials.apiUrl;

    if (!apiUrl) {
        throw new UsageError("No API URL configured. Run `neore login --api-url <url>` or set NEORE_API_URL.");
    }

    if (!apiKey) {
        throw new UsageError("Not logged in. Run `neore login` or set NEORE_API_KEY.");
    }

    return new NeoreClient({ apiKey, baseUrl: apiUrl, fetch: context.fetch });
};

const listQuery = (flags: Flags) => {
    return { cursor: flags.cursor, limit: limitFlag(flags) };
};

/** A list, or every page of it with `--all`. */
const list = async <T>(client: NeoreClient, path: string, flags: Flags, extra: Record<string, string> = {}): Promise<Page<T>> =>
    flags.all
        ? { data: await client.listAll<T>(path, extra), nextCursor: null }
        : await client.request<Page<T>>("GET", path, { query: { ...extra, ...listQuery(flags) } });

const printNextCursor = (context: Context, page: Page<unknown>): void => {
    if (page.nextCursor) {
        context.io.stderr.write(`More results: --cursor ${page.nextCursor} (or --all)\n`);
    }
};

export const CONFIRM_ANSWERS: ReadonlySet<string> = new Set(["y", "yes"]);

// ─── Chat ───────────────────────────────────────────────────────────────────

/** How long `--no-stream` waits: the server answers within 5 minutes. */
const BLOCKING_TIMEOUT_MS = 6 * 60 * 1000;

const sendPrompt = async (context: Context, client: NeoreClient, flags: Flags, path: string, body: Record<string, unknown>): Promise<{ threadId: string }> => {
    if (flags["no-stream"]) {
        const result = await client.request<ChatCompleted>("POST", path, { body: { ...body, stream: false }, timeoutMs: BLOCKING_TIMEOUT_MS });

        if (flags.json) {
            printJson(context.io, result);
        } else {
            context.io.stdout.write(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
        }

        if (result.status !== "done") {
            throw new ApiError({ code: result.status, message: `The reply did not finish (${result.status}).`, status: 0 });
        }

        return { threadId: result.threadId };
    }

    const started = await client.request<ChatStarted>("POST", path, { body: { ...body, stream: true } });

    if (flags.json) {
        context.io.stdout.write(`${JSON.stringify({ messageId: started.messageId, threadId: started.threadId, type: "started" })}\n`);
    }

    await renderStream(client.stream(started.streamToken), context.io, { json: flags.json, showReasoning: flags.reasoning });

    return { threadId: started.threadId };
};

// ─── Thread start / send ────────────────────────────────────────────────────

/** Exit codes of `thread start|send` for an answer: a reply (0), a failed run (1), no finished reply yet (2). */
const THREAD_EXIT = { failed: 1, ok: 0, other: 2 } as const;

/**
 * `ChatCompleted.status` values that mean the reply cannot be read from this
 * answer (the five-minute wait or the read budget ran out, or the read was cut):
 * not a failed run, so the caller is told where to read it later. A run paused
 * on a person (`waiting_on_person`) also exits 2, with what it is waiting on.
 */
const UNFINISHED_STATUSES: ReadonlySet<string> = new Set(["interrupted", "relay_budget", "relay_timeout", "unknown"]);

/** Error codes after which the run may have started, besides any 5xx: the send was lost, or a retry found it in progress or could not tell. */
const MAYBE_RUNNING_CODES: ReadonlySet<string> = new Set(["idempotency_in_progress", "idempotency_outcome_unknown", "network_error"]);

const readLaterHint = (threadId: string | undefined): string =>
    threadId
        ? `read it later with \`neore threads show ${threadId}\``
        : "find the new thread with `neore threads ls`, then read it with `neore threads show <thread-id>`";

/**
 * Whether the server may have run the send despite the error: a 5xx, one of {@link MAYBE_RUNNING_CODES}, or a success
 * status whose body could not be read.
 */
const isPossiblyRun = (error: ApiError): boolean =>
    error.status >= 500 || MAYBE_RUNNING_CODES.has(error.code) || (error.code === "invalid_response" && error.status >= 200 && error.status < 300);

/** A success answer from `POST /chat` that names no thread: the run started, but the CLI cannot say where. */
const requireThreadId = <T extends { threadId?: unknown }>(answer: T | null, status: number): T & { threadId: string } => {
    if (answer === null || typeof answer !== "object" || typeof answer.threadId !== "string" || answer.threadId === "") {
        throw new ApiError({ code: "invalid_response", message: "The API answered without a thread id.", status });
    }

    return answer as T & { threadId: string };
};

/** Runs one send; an error after which the run may have started names where to find it instead of inviting a resend. */
const withReadLaterHint = async <T>(threadId: string | undefined, request: Promise<T>): Promise<T> => {
    try {
        return await request;
    } catch (error) {
        if (error instanceof ApiError && isPossiblyRun(error)) {
            // A new invocation sends a new idempotency key, so sending again could start and bill a second run.
            throw new ApiError({
                code: error.code,
                details: error.details,
                message: `${error.message} The run may have started; ${readLaterHint(threadId)} before sending it again.`,
                requestId: error.requestId,
                status: error.status,
            });
        }

        throw error;
    }
};

/** The flags `thread start|send` use. Every flag is shared, so any other one would be dropped while a billed run starts. */
const THREAD_FLAGS: ReadonlySet<string> = new Set(["api-key", "api-url", "effort", "fresh", "help", "json", "model", "wait"]);

/** Refuses a flag `command` would drop, naming it; every flag is shared, so a run would otherwise start without it. */
export const refuseUnusedFlags = (command: string, flags: Flags, allowed: ReadonlySet<string>, hint: string): void => {
    const unused = Object.keys(flags).filter((flag) => !allowed.has(flag));

    if (unused.length > 0) {
        throw new UsageError(`\`${command}\` has no ${unused.map((flag) => `--${flag}`).join(", ")}. ${hint}`);
    }
};

/** Refuses a flag `thread start|send` would drop; checked before stdin is read, so an open pipe cannot hold it back. */
const refuseUnusedThreadFlags = (flags: Flags): void => {
    if (Object.keys(flags).includes("thread")) {
        throw new UsageError("`thread` has no -t/--thread: the thread id is the first argument of `thread send`.");
    }

    refuseUnusedFlags("thread", flags, THREAD_FLAGS, "It takes -m, --effort, --wait and --json (`thread send` also --fresh); --wait waits for the reply.");

    // A bad value is refused here too, so it never waits on stdin.
    effortFlag(flags);
};

const postThread = async (context: Context, flags: Flags, threadId: string | undefined, prompt: string): Promise<number> => {
    const reasoningEffort = effortFlag(flags);
    const client = await clientFor(context, flags);
    const body = {
        model: flags.model,
        prompt,
        ...(flags.fresh && { fresh: true }),
        ...(reasoningEffort !== undefined && { reasoningEffort }),
        ...(threadId && { threadId }),
    };

    if (!flags.wait) {
        const started = await withReadLaterHint(
            threadId,
            client
                .request<ChatStarted>("POST", "/chat", { body: { ...body, stream: true }, retryAmbiguous: false })
                .then((answer) => requireThreadId(answer, 202)),
        );

        if (flags.json) {
            // `null`, not a missing key, when the answer names no message: the shape stays the same for a JSON caller.
            printJson(context.io, { messageId: started.messageId ?? null, threadId: started.threadId });
        } else {
            context.io.stdout.write(`${started.threadId}\n`);
        }

        return THREAD_EXIT.ok;
    }

    const result = await withReadLaterHint(
        threadId,
        client
            .request<ChatCompleted>("POST", "/chat", { body: { ...body, stream: false }, retryAmbiguous: false, timeoutMs: BLOCKING_TIMEOUT_MS })
            .then((answer) => {
                // An empty reply is a run that finished without writing; a missing one is an answer that cannot be read.
                if (typeof (answer as { text?: unknown } | null)?.text !== "string") {
                    throw new ApiError({ code: "invalid_response", message: "The API answered without the reply text.", status: 200 });
                }

                return requireThreadId(answer, 200);
            }),
    );

    const colors = paint(shouldUseColor(context.io.stderr, context.io.env));

    if (flags.json) {
        printJson(context.io, result);
    } else {
        // Only a finished reply goes to stdout; a cut or failed one is read from the thread, as the message below says.
        if (result.status === "done" && result.text) {
            context.io.stdout.write(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
        }

        context.io.stderr.write(colors.dim(`thread ${result.threadId}\n`));
    }

    if (result.status === "done") {
        return THREAD_EXIT.ok;
    }

    if (result.status === "waiting_on_person") {
        const { question, toolName } = result.pendingRequest ?? {};
        const asked = oneLine(question ?? (toolName ? `approve ${toolName}` : "an answer"));

        context.io.stderr.write(
            `${colors.red("error:")} the run is waiting on a person (${asked}). Answer it in the app, then read the reply with \`neore threads show ${result.threadId}\`.\n`,
        );

        return THREAD_EXIT.other;
    }

    if (UNFINISHED_STATUSES.has(result.status)) {
        context.io.stderr.write(
            `${colors.red("error:")} no finished reply yet (${result.status}). Read it later with \`neore threads show ${result.threadId}\`.\n`,
        );

        return THREAD_EXIT.other;
    }

    context.io.stderr.write(
        `${colors.red("error:")} the run ended in failure (${result.status}). See what happened with \`neore threads show ${result.threadId}\`.\n`,
    );

    return THREAD_EXIT.failed;
};

/** The prompt from the arguments, or from piped stdin when there are none. */
export const promptFrom = async (context: Context, args: ReadonlyArray<string>): Promise<string> => {
    const prompt = args.join(" ").trim();

    if (prompt || context.stdinIsTTY) {
        return prompt;
    }

    const piped = await context.readStdin();

    return piped?.trim() ?? "";
};

export const threadStart = async (context: Context, { args, flags }: ParsedCommand): Promise<number> => {
    refuseUnusedThreadFlags(flags);

    const prompt = await promptFrom(context, args);

    if (!prompt) {
        throw new UsageError("Missing <prompt>.");
    }

    return await postThread(context, flags, undefined, prompt);
};

export const threadSend = async (context: Context, { args, flags }: ParsedCommand): Promise<number> => {
    refuseUnusedThreadFlags(flags);

    const threadId = requireArgument(args, "thread-id");
    const prompt = await promptFrom(context, args.slice(1));

    if (!prompt) {
        throw new UsageError("Missing <prompt>.");
    }

    return await postThread(context, flags, threadId, prompt);
};

const repl = async (context: Context, client: NeoreClient, flags: Flags): Promise<void> => {
    const colors = paint(shouldUseColor(context.io.stderr, context.io.env));
    let threadId = flags.thread;

    context.io.stderr.write(colors.dim("Interactive chat. /new starts a new thread, /exit or Ctrl-D quits.\n"));

    while (true) {
        const line = await context.readLine(colors.cyan("› "));

        if (line === null || line.trim() === "/exit") {
            return;
        }

        if (line.trim() === "/new") {
            threadId = undefined;
            context.io.stderr.write(colors.dim("New thread.\n"));
            continue;
        }

        if (!line.trim()) {
            continue;
        }

        try {
            ({ threadId } = await sendPrompt(context, client, flags, "/chat", { model: flags.model, prompt: line, threadId }));
        } catch (error) {
            // One failed turn does not end the session.
            reportError(context, error);
        }
    }
};

export const chat = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    let prompt = args.join(" ").trim();

    if (!prompt && !context.stdinIsTTY) {
        const piped = await context.readStdin();

        prompt = piped?.trim() ?? "";
    }

    if (!prompt) {
        if (!context.stdinIsTTY) {
            throw new UsageError("No prompt given.");
        }

        await repl(context, client, flags);

        return;
    }

    const { threadId } = await sendPrompt(context, client, flags, "/chat", { model: flags.model, prompt, threadId: flags.thread });

    if (!flags.json) {
        context.io.stderr.write(paint(shouldUseColor(context.io.stderr, context.io.env)).dim(`thread ${threadId}\n`));
    }
};

// ─── Account ────────────────────────────────────────────────────────────────

/** Show the code, then wait for the person to approve it elsewhere. Resolves with the new key. */
const deviceLogin = async (context: Context, apiUrl: string): Promise<string> => {
    const code = await requestDeviceCode(context, apiUrl, context.hostname);
    const minutes = Math.max(1, Math.round((code.expiresAtMs - context.now()) / 60_000));

    context.io.stderr.write(
        [
            "To sign in, open this page in a browser on any device and sign in to your account:",
            `  ${code.verificationUri}`,
            "Then enter this code:",
            `  ${formatUserCode(code.userCode)}`,
            `Or open this link, which has the code filled in: ${code.verificationUriComplete}`,
            `Waiting for approval (the code expires in ${String(minutes)} minutes; Ctrl-C cancels)...`,
            "",
        ].join("\n"),
    );

    context.io.stderr.write(`Signing in to ${new URL(apiUrl).host}\n`);

    return pollForKey(context, apiUrl, code);
};

/** `https://API.test/` and `https://api.test` name the same server. */
const isSameServer = (left: string, right: string): boolean =>
    URL.canParse(left) && URL.canParse(right) && stripTrailingSlashes(new URL(left).href) === stripTrailingSlashes(new URL(right).href);

export const login = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    if (flags.device && flags.key !== undefined) {
        throw new UsageError("--device signs in by code; it does not take a key.");
    }

    const existing = await readConfig(context.configFile);
    const configured = flags["api-url"] ?? context.io.env["NEORE_API_URL"] ?? existing.apiUrl;

    // Without a terminal nobody can type the URL, and asking would wait on an idle stdin (or swallow a piped key as the URL).
    if (configured === undefined && !context.stdinIsTTY) {
        throw new UsageError("There is no terminal to ask for the API URL. Pass `--api-url <url>` or set NEORE_API_URL.");
    }

    const apiUrl = (configured ?? (await context.readLine("API URL (e.g. https://api.example.com): ")) ?? "").trim();

    if (!apiUrl || !URL.canParse(apiUrl)) {
        throw new UsageError("An absolute API URL is required (--api-url).");
    }

    if (flags.device) {
        assertSecureBaseUrl(apiUrl);
    }

    const replaced = existing.apiKey;
    let apiKey = flags.device ? await deviceLogin(context, apiUrl) : flags.key?.trim();

    if (!apiKey) {
        const entered = context.stdinIsTTY ? await context.readLine("Paste your API key: ", { secret: true }) : await context.readStdin();

        apiKey = entered?.trim();
    }

    if (!apiKey) {
        throw new UsageError("No API key given. Create one in Settings → API keys.");
    }

    // Verify BEFORE saving, so a typo never replaces a working key. A device sign-in has spent its code by now,
    // so when the check or the save fails the key it was just issued is revoked (best effort) instead of left
    // active and unused, where retries would stack toward the key limit.
    let me: { scopes: string[]; userId: string };

    try {
        // A device key that fails the check is revoked below, so the check gets the device flow's time limit, not minutes of retries.
        const client = new NeoreClient({ apiKey, baseUrl: apiUrl, fetch: context.fetch, ...(flags.device && { retries: 0, timeoutMs: REQUEST_TIMEOUT_MS }) });

        me = await client.request<{ scopes: string[]; userId: string }>("GET", "/me");
        await writeConfig({ apiKey, apiUrl }, context.configFile);
    } catch (error) {
        if (flags.device) {
            const isRevoked = await revokeIssuedKey(context, apiUrl, apiKey);

            context.io.stderr.write(
                isRevoked
                    ? "The new key could not be checked or saved, so it was revoked and nothing was changed. Run `neore login --device` again.\n"
                    : "The new key could not be checked or saved and could not be revoked from here: revoke it in Settings -> API keys, then run `neore login --device` again.\n",
            );
        }

        throw error;
    }

    // Each device sign-in mints a new year-long key, and the server only revokes one issued in the last 30 minutes.
    const isDevice = Boolean(flags.device);

    if (isDevice && replaced && replaced !== apiKey && existing.apiUrl !== undefined && isSameServer(existing.apiUrl, apiUrl)) {
        context.io.stderr.write("Your previous key is still valid; revoke it in Settings -> API keys if nothing else uses it.\n");
    }

    if (flags.json) {
        printJson(context.io, { apiUrl, configFile: context.configFile, scopes: me.scopes });

        return;
    }

    context.io.stdout.write(`Logged in to ${apiUrl}. Scopes: ${me.scopes.join(", ") || "none"}.\nKey saved to ${context.configFile} (mode 0600).\n`);
};

export const logout = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    await deleteConfig(context.configFile);

    if (flags.json) {
        printJson(context.io, { loggedOut: true });
    } else {
        context.io.stdout.write("Logged out. The key itself is still valid — revoke it in Settings → API keys if it leaked.\n");
    }
};

export const whoami = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    const me = await client.request<{ apiKeyId: string; scopes: string[]; userId: string }>("GET", "/me");

    if (flags.json) {
        printJson(context.io, me);
    } else {
        context.io.stdout.write(`user ${me.userId}\nkey  ${me.apiKeyId}\nscopes ${me.scopes.join(", ")}\n`);
    }
};

interface Check {
    detail: string;
    name: string;
    ok: boolean;
}

/** Everything that stands between the user and a working CLI, checked in order. Exit 1 if any fails. */
export const doctor = async (context: Context, { flags }: ParsedCommand): Promise<boolean> => {
    const checks: Check[] = [];
    const file = await readConfig(context.configFile).catch((error: unknown) => {
        checks.push({ detail: error instanceof Error ? error.message : String(error), name: "config", ok: false });

        return {};
    });
    const credentials = resolveCredentials(file, context.io.env);
    const apiUrl = flags["api-url"] ?? credentials.apiUrl;
    const apiKey = flags["api-key"] ?? credentials.apiKey;
    const perms = await insecurePermissions(context.configFile);

    checks.push(
        perms
            ? { detail: `${context.configFile} is mode ${perms}; run: chmod 600 "${context.configFile}"`, name: "config permissions", ok: false }
            : { detail: context.configFile, name: "config permissions", ok: true },
        { detail: apiUrl ?? "not set (neore login --api-url, or NEORE_API_URL)", name: "api url", ok: Boolean(apiUrl) },
        { detail: apiKey ? `${apiKey.slice(0, 6)}…` : "not set (neore login, or NEORE_API_KEY)", name: "api key", ok: Boolean(apiKey) },
    );

    if (apiUrl) {
        const started = Date.now();

        try {
            const response = await context.fetch(`${stripTrailingSlashes(apiUrl)}/api/v1/openapi.json`, { signal: AbortSignal.timeout(15_000) });
            const spec = response.ok ? ((await response.json()) as { info?: { version?: string } }) : undefined;

            checks.push({
                detail: response.ok ? `API ${spec?.info?.version ?? "?"} in ${String(Date.now() - started)}ms` : `HTTP ${String(response.status)}`,
                name: "connectivity",
                ok: response.ok,
            });
        } catch (error) {
            checks.push({ detail: error instanceof Error ? error.message : String(error), name: "connectivity", ok: false });
        }
    }

    if (apiUrl && apiKey) {
        try {
            const me = await new NeoreClient({ apiKey, baseUrl: apiUrl, fetch: context.fetch, retries: 0 }).request<{ scopes: string[] }>("GET", "/me");

            checks.push({ detail: `valid; scopes: ${me.scopes.join(", ") || "none"}`, name: "key", ok: true });
        } catch (error) {
            checks.push({ detail: error instanceof ApiError ? `${error.code}: ${error.message}` : String(error), name: "key", ok: false });
        }
    }

    const isOk = checks.every((check) => check.ok);

    if (flags.json) {
        printJson(context.io, { checks, ok: isOk });
    } else {
        const colors = paint(shouldUseColor(context.io.stdout, context.io.env));

        for (const check of checks) {
            context.io.stdout.write(`${check.ok ? colors.green("✓") : colors.red("✗")} ${check.name.padEnd(18)} ${check.detail}\n`);
        }
    }

    return isOk;
};

// ─── Resources ──────────────────────────────────────────────────────────────

export const models = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    const page = await client.request<Page<{ chat: boolean; id: string; mode: string; name: string; provider: string }>>("GET", "/models");

    if (flags.json) {
        printJson(context.io, page.data);

        return;
    }

    context.io.stdout.write(
        formatTable([
            ["ID", "NAME", "PROVIDER", "MODE"],
            ...page.data.map((model) => [model.id, model.name, model.provider, model.chat ? "chat" : model.mode]),
        ]),
    );
};

export const threadsList = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const page = await list<Thread>(await clientFor(context, flags), "/threads", flags);

    if (flags.json) {
        printJson(context.io, page);

        return;
    }

    context.io.stdout.write(
        formatTable([
            ["ID", "UPDATED", "TITLE"],
            ...page.data.map((thread) => [thread.id, formatDate(thread.updatedAt ?? thread.createdAt), thread.title ?? "(untitled)"]),
        ]),
    );
    printNextCursor(context, page);
};

export const threadsShow = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    const id = requireArgument(args, "thread-id");
    const [thread, messages] = await Promise.all([
        client.request<Thread>("GET", `/threads/${encodeURIComponent(id)}`),
        client.listAll<Message>(`/threads/${encodeURIComponent(id)}/messages`, {}, 500),
    ]);
    // The API pages newest first; a transcript reads oldest first.
    const ordered = messages.toReversed();

    if (flags.json) {
        printJson(context.io, { ...thread, messages: ordered });

        return;
    }

    const colors = paint(shouldUseColor(context.io.stdout, context.io.env));

    context.io.stdout.write(`${colors.bold(thread.title ?? "(untitled)")}  ${colors.dim(thread.id)}\n\n`);

    for (const message of ordered) {
        context.io.stdout.write(`${colors.cyan(message.role)} ${colors.dim(formatDate(message.createdAt))}\n${message.text}\n\n`);
    }
};

export const threadsRm = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const id = requireArgument(args, "thread-id");

    if (!flags.yes) {
        if (!context.stdinIsTTY) {
            throw new UsageError("Refusing to delete without confirmation; pass --yes.");
        }

        const answer = await context.readLine(`Delete thread ${id} permanently? [y/N] `);

        if (!CONFIRM_ANSWERS.has(answer?.trim().toLowerCase() ?? "")) {
            context.io.stderr.write("Aborted.\n");

            return;
        }
    }

    const client = await clientFor(context, flags);
    const result = await client.request<{ deleted: boolean; id: string }>("DELETE", `/threads/${encodeURIComponent(id)}`);

    if (flags.json) {
        printJson(context.io, result);
    } else {
        context.io.stdout.write(`Deleted ${id}.\n`);
    }
};

export const skillsList = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const page = await list<{ description: string; enabled: boolean; id: string; name: string; slug: string }>(
        await clientFor(context, flags),
        "/skills",
        flags,
    );

    if (flags.json) {
        printJson(context.io, page);

        return;
    }

    context.io.stdout.write(
        formatTable([
            ["SLUG", "NAME", "ENABLED", "DESCRIPTION"],
            ...page.data.map((skill) => [skill.slug, skill.name, skill.enabled ? "yes" : "no", skill.description]),
        ]),
    );
    printNextCursor(context, page);
};

export const skillsRun = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    const skill = requireArgument(args, "skill");
    const input = flags.input ?? args.slice(1).join(" ");
    const { threadId } = await sendPrompt(context, client, flags, `/skills/${encodeURIComponent(skill)}/run`, {
        input: input || undefined,
        model: flags.model,
        threadId: flags.thread,
    });

    if (!flags.json) {
        context.io.stderr.write(paint(shouldUseColor(context.io.stderr, context.io.env)).dim(`thread ${threadId}\n`));
    }
};

interface Task {
    cronExpression: string | null;
    id: string;
    lastError: string | null;
    lastRunThreadId: string | null;
    lastSkippedAt?: number | null;
    lastSkipReason?: string | null;
    nextRunAt: number | null;
    precheckLookedAt?: number | null;
    resultSummary: string | null;
    runs?: { finalAnswer: string | null; round: number; startedAt: number; status: string }[];
    schedulePausedReason?: string | null;
    status: string;
    timezone: string | null;
    timezoneMode: "fixed" | "follow" | null;
    title: string;
    waitAfterRunMinutes?: number | null;
}

/** Minutes in the largest unit that divides them: `45m`, `2h`, `1d`. */
const formatMinutes = (minutes: number): string => {
    if (minutes % (24 * 60) === 0) {
        return `${String(minutes / (24 * 60))}d`;
    }

    return minutes % 60 === 0 ? `${String(minutes / 60)}h` : `${String(minutes)}m`;
};

/** A task's cron with the zone it is read in, or its wait after each run. */
const scheduleOf = ({ cronExpression, timezone, timezoneMode, waitAfterRunMinutes }: Task): string => {
    if (waitAfterRunMinutes) {
        return `${formatMinutes(waitAfterRunMinutes)} after each run`;
    }

    if (!cronExpression) {
        return "-";
    }

    return `${cronExpression} (${timezone ?? "UTC"}${timezoneMode === "follow" ? ", follows you" : ""})`;
};

/** The next start, when there is one: a task that waits after each run has none until its run is over. */
const nextOf = ({ nextRunAt }: Task): string => (nextRunAt === null ? "" : `, next ${formatDate(nextRunAt)}`);

export const tasksList = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const page = await list<Task>(await clientFor(context, flags), "/tasks", flags);

    if (flags.json) {
        printJson(context.io, page);

        return;
    }

    context.io.stdout.write(
        formatTable([["ID", "STATUS", "SCHEDULE", "TITLE"], ...page.data.map((task) => [task.id, task.status, scheduleOf(task), task.title])]),
    );
    printNextCursor(context, page);
};

export const tasksCreate = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const title = flags.title ?? args.join(" ");
    const instructions = flags.instructions ?? (context.stdinIsTTY ? undefined : ((await context.readStdin()) ?? undefined));

    if (!title.trim()) {
        throw new UsageError("--title is required.");
    }

    if (!instructions?.trim()) {
        throw new UsageError("--instructions is required (or pipe them on stdin).");
    }

    const client = await clientFor(context, flags);
    const result = await client.request<{ id: string }>("POST", "/tasks", {
        body: {
            cronExpression: flags.cron,
            instructions: instructions.trim(),
            model: flags.model,
            precheck: checkFlags(flags),
            scope: scopeFlags(flags),
            skillId: flags.skill,
            successCriteria: flags.criteria,
            ...(flags.timezone === "follow" ? { timezoneMode: "follow" } : { timezone: flags.timezone }),
            title: title.trim(),
            waitAfterRunMinutes: waitAfterRunFlag(flags),
        },
    });

    if (flags.json) {
        printJson(context.io, result);
    } else {
        context.io.stdout.write(`Created task ${result.id}. Start it with: neore tasks run ${result.id}\n`);
    }
};

export const tasksRun = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const id = requireArgument(args, "task-id");
    const client = await clientFor(context, flags);
    const result = await client.request<{ status: string }>("POST", `/tasks/${encodeURIComponent(id)}/run`);

    if (flags.json) {
        printJson(context.io, { id, ...result });
    } else {
        context.io.stdout.write(`Task ${id}: ${result.status}. Follow it with: neore tasks status ${id}\n`);
    }
};

export const tasksStatus = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const id = requireArgument(args, "task-id");
    const client = await clientFor(context, flags);
    const task = await client.request<Task>("GET", `/tasks/${encodeURIComponent(id)}`);

    if (flags.json) {
        printJson(context.io, task);

        return;
    }

    const lines = [
        `${task.title}  (${task.status})`,
        task.cronExpression ? `schedule  ${scheduleOf(task)}, next ${formatDate(task.nextRunAt)}` : undefined,
        task.waitAfterRunMinutes ? `schedule  ${scheduleOf(task)}${nextOf(task)}` : undefined,
        task.schedulePausedReason ? `paused    ${task.schedulePausedReason} Turn it back on in the app.` : undefined,
        task.precheckLookedAt ? `looked    ${formatDate(task.precheckLookedAt)}` : undefined,
        task.lastSkippedAt && task.lastSkipReason ? `skipped   ${formatDate(task.lastSkippedAt)}: ${task.lastSkipReason.replaceAll("_", " ")}` : undefined,
        task.lastRunThreadId ? `thread    ${task.lastRunThreadId}` : undefined,
        task.lastError ? `error     ${task.lastError}` : undefined,
        task.resultSummary ? `\n${task.resultSummary}` : undefined,
    ].filter(Boolean);

    context.io.stdout.write(`${lines.join("\n")}\n`);

    if (task.runs?.length) {
        context.io.stdout.write(
            `\n${formatTable([["ROUND", "STARTED", "STATUS"], ...task.runs.map((run) => [String(run.round), formatDate(run.startedAt), run.status])])}`,
        );
    }
};

// ─── Workflows ──────────────────────────────────────────────────────────────

interface Workflow {
    description: string | null;
    id: string;
    inputs: { properties?: Record<string, { description?: string; enum?: string[]; type: string }>; required?: string[] } | null;
    results: { name: string }[];
    title: string;
}

interface WorkflowRun {
    error: string | null;
    id: string;
    result: Record<string, unknown> | null;
    startedAt: number | null;
    status: string;
    steps: { error: string | null; id: string; status: string; type: string }[];
    waitingForAnswer: boolean;
}

export const workflowsList = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const page = await list<Workflow>(await clientFor(context, flags), "/workflows", flags);

    if (flags.json) {
        printJson(context.io, page);

        return;
    }

    context.io.stdout.write(
        formatTable([
            ["ID", "INPUTS", "TITLE"],
            ...page.data.map(({ id, inputs, title }) => [id, Object.keys(inputs?.properties ?? {}).join(", ") || "-", title]),
        ]),
    );
    printNextCursor(context, page);
};

export const workflowsShow = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const id = requireArgument(args, "workflow-id");
    const client = await clientFor(context, flags);
    const workflow = await client.request<Workflow>("GET", `/workflows/${encodeURIComponent(id)}`);

    if (flags.json) {
        printJson(context.io, workflow);

        return;
    }

    const fields = Object.entries(workflow.inputs?.properties ?? {});

    context.io.stdout.write(`${[workflow.title, workflow.description].filter(Boolean).join("\n")}\n`);

    if (fields.length > 0) {
        context.io.stdout.write(
            `\n${formatTable([
                ["INPUT", "TYPE", "REQUIRED", "DESCRIPTION"],
                ...fields.map(([name, field]) => [
                    name,
                    field.enum ? field.enum.join(" | ") : field.type,
                    workflow.inputs?.required?.includes(name) ? "yes" : "no",
                    field.description ?? "",
                ]),
            ])}`,
        );
    }

    if (workflow.results.length > 0) {
        context.io.stdout.write(`\nresult: ${workflow.results.map(({ name }) => name).join(", ")}\n`);
    }
};

/** `name=value` words, or the whole object with `-i`. The server reads a text as its field's type. */
const workflowInputs = (words: ReadonlyArray<string>, json: string | undefined): Record<string, unknown> => {
    let inputs: Record<string, unknown> = {};

    if (json !== undefined) {
        try {
            inputs = JSON.parse(json) as Record<string, unknown>;
        } catch {
            throw new UsageError("--input must be a JSON object.");
        }

        if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs)) {
            throw new UsageError("--input must be a JSON object.");
        }
    }

    for (const word of words) {
        const at = word.indexOf("=");

        if (at < 1) {
            throw new UsageError(`"${word}" is not an input. Write it as name=value.`);
        }

        inputs[word.slice(0, at)] = word.slice(at + 1);
    }

    return inputs;
};

const WORKFLOW_ENDED: ReadonlySet<string> = new Set(["cancelled", "completed", "failed"]);
const WORKFLOW_POLL_MS = 3000;
const WORKFLOW_WAIT_MS = 10 * 60 * 1000;

const printWorkflowRun = (context: Context, run: WorkflowRun): void => {
    context.io.stdout.write(`${[`run ${run.id}  (${run.status})`, run.error ? `error  ${run.error}` : undefined].filter(Boolean).join("\n")}\n`);

    if (run.waitingForAnswer) {
        context.io.stdout.write("A question is waiting for you in the app.\n");
    }

    if (run.steps.length > 0) {
        context.io.stdout.write(
            `\n${formatTable([["STEP", "TYPE", "STATUS", "ERROR"], ...run.steps.map((step) => [step.id, step.type, step.status, step.error ?? ""])])}`,
        );
    }

    if (run.result && Object.keys(run.result).length > 0) {
        context.io.stdout.write(`\n${JSON.stringify(run.result, null, 2)}\n`);
    }
};

export const workflowsRun = async (context: Context, { args, flags }: ParsedCommand): Promise<number | void> => {
    const id = requireArgument(args, "workflow-id");
    const inputs = workflowInputs(args.slice(1), flags.input);
    const client = await clientFor(context, flags);
    const started = await client.request<{ id: string }>("POST", `/workflows/${encodeURIComponent(id)}/runs`, { body: { inputs } });

    if (!flags.wait) {
        if (flags.json) {
            printJson(context.io, started);
        } else {
            context.io.stdout.write(`Started run ${started.id}. Follow it with: neore workflows status ${started.id}\n`);
        }

        return undefined;
    }

    // At once and apart from the result, so an interrupted wait still leaves the id to follow.
    context.io.stderr.write(`run ${started.id}\n`);

    const until = context.now() + WORKFLOW_WAIT_MS;
    let run = await client.request<WorkflowRun>("GET", `/workflow-runs/${encodeURIComponent(started.id)}`);

    // A question can wait for days, so there is nothing to wait for here.
    while (!WORKFLOW_ENDED.has(run.status) && !run.waitingForAnswer && context.now() < until) {
        await context.sleep(WORKFLOW_POLL_MS);
        run = await client.request<WorkflowRun>("GET", `/workflow-runs/${encodeURIComponent(started.id)}`);
    }

    if (flags.json) {
        printJson(context.io, run);
    } else {
        printWorkflowRun(context, run);
    }

    if (run.status === "completed") {
        return THREAD_EXIT.ok;
    }

    return WORKFLOW_ENDED.has(run.status) ? THREAD_EXIT.failed : THREAD_EXIT.other;
};

export const workflowsStatus = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    const run = await client.request<WorkflowRun>("GET", `/workflow-runs/${encodeURIComponent(requireArgument(args, "run-id"))}`);

    if (flags.json) {
        printJson(context.io, run);
    } else {
        printWorkflowRun(context, run);
    }
};

export const workflowsCancel = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const id = requireArgument(args, "run-id");
    const client = await clientFor(context, flags);
    const result = await client.request<{ cancelled: boolean }>("POST", `/workflow-runs/${encodeURIComponent(id)}/cancel`);

    if (flags.json) {
        printJson(context.io, { id, ...result });
    } else {
        context.io.stdout.write(result.cancelled ? `Run ${id} is stopping.\n` : `Run ${id} had already ended.\n`);
    }
};

const MIME_BY_EXTENSION: Record<string, string> = {
    ".csv": "text/csv",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".htm": "text/html",
    ".html": "text/html",
    ".json": "application/json",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export const guessMimeType = (path: string): string | undefined => MIME_BY_EXTENSION[extname(path).toLowerCase()];

export const kbUpload = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const path = requireArgument(args, "file");
    const mimeType = flags.type ?? guessMimeType(path);

    if (!mimeType) {
        throw new UsageError(`Cannot tell the type of ${basename(path)}; pass --type <mime>.`);
    }

    const client = await clientFor(context, flags);
    const bytes = await context.readFile(path);
    const name = basename(path);
    const uploadId = await client.upload(bytes, { mimeType, name });
    const file = await client.request<{ id: string; status: string }>("POST", "/knowledge/files", { body: { name, uploadId } });

    if (flags.json) {
        printJson(context.io, file);
    } else {
        context.io.stdout.write(`Uploaded ${name} (${file.id}); indexing. Check with: neore kb ls\n`);
    }
};

export const kbList = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const page = await list<{ id: string; name: string; size: number; status: string }>(await clientFor(context, flags), "/knowledge/files", flags);

    if (flags.json) {
        printJson(context.io, page);

        return;
    }

    context.io.stdout.write(formatTable([["ID", "STATUS", "SIZE", "NAME"], ...page.data.map((file) => [file.id, file.status, String(file.size), file.name])]));
    printNextCursor(context, page);
};

export const kbSearch = async (context: Context, { args, flags }: ParsedCommand): Promise<void> => {
    const query = args.join(" ").trim();

    if (!query) {
        throw new UsageError("Missing <query>.");
    }

    const client = await clientFor(context, flags);
    const page = await client.request<Page<{ content: string; fileName: string; score: number }>>("GET", "/knowledge/search", { query: { q: query } });

    if (flags.json) {
        printJson(context.io, page.data);

        return;
    }

    if (page.data.length === 0) {
        context.io.stdout.write("No matches.\n");

        return;
    }

    const colors = paint(shouldUseColor(context.io.stdout, context.io.env));

    for (const hit of page.data) {
        context.io.stdout.write(`${colors.bold(hit.fileName)} ${colors.dim(hit.score.toFixed(3))}\n${hit.content.trim()}\n\n`);
    }
};

const POLICY_WARNINGS: Readonly<Record<PolicyListWarning, string>> = {
    "embedding-model-missing": `models.allowed does not list "${EMBEDDING_MODEL_ID}": memory and knowledge search falls back to keywords.`,
    "rerank-model-missing": `models.allowed does not list "${RERANK_MODEL_ID}": search results are not reranked.`,
    "workers-ai-provider-missing": `providers.allowed does not list "${WORKERS_AI_PROVIDER}": search falls back to keywords. Claude models come through "${CLAUDE_PROVIDER}".`,
};

interface PolicyEntry {
    canEdit: boolean;
    organizationId: string;
    organizationName: string;
    policy: OrganizationPolicy | null;
    revision: number | null;
    role: string;
    unreadable: boolean;
    updatedAt: number | null;
}

const settingText = (entry: { locked: boolean; value: boolean }): string => `${entry.locked ? "locked" : "default"} ${entry.value ? "on" : "off"}`;

const policyLines = (entry: PolicyEntry): string[] => {
    const { policy } = entry;

    if (entry.unreadable) {
        return [
            `The stored policy cannot be read, so runs treat the organization as restricted.${entry.canEdit ? " Replace it in the app: organization settings, Organization policy." : " An organization owner can replace it in the app."}`,
        ];
    }

    if (!policy) {
        return ["No policy set: members may use any model, provider and setting."];
    }

    const lines = [
        `models:        ${policy.models ? policy.models.allowed.join(", ") : "any"}`,
        `providers:     ${policy.providers ? policy.providers.allowed.join(", ") : "any"}`,
        `permissionCap: ${policy.permissionCap ?? "none"}`,
        `maxThreadMode: ${policy.maxThreadMode ?? "none"}`,
        `retention:     ${policy.retention ? `archived chats are deleted after ${String(policy.retention.archivedDays)} days` : "none"}`,
        `telemetry:     ${policy.telemetry === "off" ? "off for every member" : "each member's own choice"}`,
    ];

    const settings = Object.entries(policy.settings ?? {});

    for (const [key, setting] of settings) {
        lines.push(`setting ${key}: ${settingText(setting)}`);
    }

    return lines;
};

/**
 * `neore policy show [--org ID]`: the policy of each organization the key's owner belongs to. A key has no active organization,
 * so the organizations are listed (or one is named). Needs a key with `models:read`.
 */
export const policyShow = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    // Every page: the command promises every organization the key's owner belongs to, so it never stops at `listAll`'s default ceiling.
    const entries = await client.listAll<PolicyEntry>("/policy", flags.org === undefined ? {} : { organization: flags.org }, Infinity);

    if (flags.json) {
        printJson(context.io, entries);

        return;
    }

    if (entries.length === 0) {
        context.io.stdout.write("You belong to no organization.\n");

        return;
    }

    const colors = paint(shouldUseColor(context.io.stdout, context.io.env));

    for (const entry of entries) {
        const revision = entry.revision === null ? "no policy yet" : `revision ${String(entry.revision)}, updated ${formatDate(entry.updatedAt)}`;

        context.io.stdout.write(
            `${colors.bold(entry.organizationName)} (${entry.organizationId}) - ${entry.role}${entry.canEdit ? ", can edit" : ""}; ${revision}\n`,
        );

        for (const line of policyLines(entry)) {
            context.io.stdout.write(`  ${line}\n`);
        }

        const warnings = entry.policy ? policyListWarnings(entry.policy) : [];

        for (const code of warnings) {
            context.io.stdout.write(`  ${colors.yellow("warning:")} ${POLICY_WARNINGS[code]}\n`);
        }
    }
};

/**
 * `neore policy check <file>`: validates a policy DOCUMENT offline (`-` reads stdin) with the parser a save applies. Exit 0 when the
 * document passes (warnings do not change that), 1 when it is refused. It decides nothing about a save: the server also needs an owner
 * of the active organization and the current revision.
 */
export const policyCheck = async (context: Context, { args, flags }: ParsedCommand): Promise<number> => {
    const path = requireArgument(args, "file");
    let text: string;

    if (path === "-") {
        const piped = await context.readStdin();

        if (piped === null) {
            throw new UsageError("Nothing piped on stdin. Pass a file, or pipe the policy to `neore policy check -`.");
        }

        text = piped;
    } else {
        try {
            text = new TextDecoder().decode(await context.readFile(path));
        } catch {
            throw new UsageError(`Cannot read ${path}.`);
        }
    }

    const parsed = parseOrganizationPolicyForSave(text);

    if (!parsed.ok) {
        if (flags.json) {
            printJson(context.io, { error: parsed.error, ok: false });
        } else {
            const colors = paint(shouldUseColor(context.io.stderr, context.io.env));

            context.io.stderr.write(`${colors.red("invalid:")} ${parsed.error}\n`);
        }

        return 1;
    }

    const warnings = policyListWarnings(parsed.policy);
    const ignored = parsed.ignoredSettings ?? [];
    const ignoredText = (key: string): string =>
        `settings.${key} is no longer a managed setting and is ignored; a save drops it. The person's own choice applies.`;

    if (flags.json) {
        printJson(context.io, {
            ignored: ignored.map((key) => {
                return { key, message: ignoredText(key) };
            }),
            ok: true,
            warnings: warnings.map((code) => {
                return { code, message: POLICY_WARNINGS[code] };
            }),
        });

        return 0;
    }

    const colors = paint(shouldUseColor(context.io.stdout, context.io.env));

    context.io.stdout.write(
        `${colors.green("valid:")} the document passes the policy checks. A save still needs an owner of the active organization and the current revision.\n`,
    );

    for (const code of warnings) {
        context.io.stdout.write(`${colors.yellow("warning:")} ${POLICY_WARNINGS[code]}\n`);
    }

    for (const key of ignored) {
        context.io.stdout.write(`${colors.yellow("warning:")} ${ignoredText(key)}\n`);
    }

    return 0;
};

export const reportError = (context: Context, error: unknown): void => {
    const colors = paint(shouldUseColor(context.io.stderr, context.io.env));

    if (error instanceof UsageError) {
        context.io.stderr.write(`${colors.red("error:")} ${error.message}\n`);

        return;
    }

    if (error instanceof ApiError) {
        context.io.stderr.write(`${colors.red(`error [${error.code}]:`)} ${error.message}\n`);

        const hint = hintFor(error);

        if (hint) {
            context.io.stderr.write(`${colors.yellow("hint:")} ${hint}\n`);
        }

        if (error.requestId) {
            context.io.stderr.write(colors.dim(`request id ${error.requestId}\n`));
        }

        return;
    }

    context.io.stderr.write(`${colors.red("error:")} ${error instanceof Error ? error.message : String(error)}\n`);
};
