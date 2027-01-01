import path from "node:path";

/**
 * Sandbox Node Action
 *
 * Internal action that manages E2B sandbox sessions and executes commands.
 * Sessions persist across tool calls within the same thread for continuity.
 * Follows the browserNode.ts pattern.
 */
import type { Sandbox } from "e2b";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../../_generated/internal";
import { runAfterOnShard } from "../../lib/shard-scheduler";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { internalAction } from "../../_generated/server";
import { storeFile } from "../../agent/client/files";
import { E2B_API_KEY } from "../../env";
import { encryptKey } from "../../lib/encryption";
import { readSecretFile } from "../lib/secret-file";
import type { SendSecretOutput, SentSecretProblem } from "./send-secret-constants";
import { SENT_SECRET_PROBLEMS } from "./send-secret-constants";
import type { OutputSnapshot, SandboxOutputs } from "./sandbox-outputs";
import { collectSandboxOutputs, MAX_OUTPUT_FILE_BYTES, sandboxOutputContentTypes, snapshotSandboxOutputs } from "./sandbox-outputs";

("use node");

const DEFAULT_TIMEOUT_MS = 300_000; // 5 minutes idle timeout
const MAX_COMMAND_TIMEOUT_MS = 300_000; // 5 minutes max per command
const MAX_OUTPUT_LENGTH = 50_000; // Truncate stdout/stderr

/** Audit-log action name per file operation; anything else logs as a write. */
const FILE_ACTION_BY_OPERATION: Record<string, "deleteFile" | "listDir" | "readFile" | "writeFile"> = {
    create: "writeFile",
    delete: "deleteFile",
    list: "listDir",
    read: "readFile",
};

const truncate = (text: string, maxLength = MAX_OUTPUT_LENGTH): string => {
    if (text.length <= maxLength) {
        return text;
    }

    return `${text.slice(0, maxLength)}\n... (truncated, ${text.length - maxLength} chars omitted)`;
};

/** A bot's computer idles this long before it is paused (state kept, no compute billed). */
const BOT_COMPUTER_IDLE_MS = 10 * 60_000;
/** E2B's own lifetime cap for a running computer: a safety net if the idle pause never runs. */
const BOT_COMPUTER_LIFETIME_MS = 60 * 60_000;
/** How long a call waits for another caller's computer to finish starting, polled this often. */
const BOT_COMPUTER_START_WAIT_MS = 90_000;
const STARTING_POLL_MS = 1000;
/** A kill that stalls must not hang the tool call that is cleaning up. */
const BOT_KILL_TIMEOUT_MS = 15_000;
/** Bounds a resume or a connection to a bot computer, so a stalled E2B call cannot hang the tool call. */
const BOT_REQUEST_TIMEOUT_MS = 20_000;

const killBotSandbox = async (sandboxId: string): Promise<void> => {
    const { Sandbox } = await import("e2b");

    await Sandbox.kill(sandboxId, { apiKey: E2B_API_KEY, requestTimeoutMs: BOT_KILL_TIMEOUT_MS }).catch(() => undefined);
};

/**
 * The bot's one long-lived computer. A paused one is resumed with `connect`, which
 * keeps its filesystem and memory. Every path arms the idle check again, so a
 * resumed computer is paused when it goes quiet.
 */
export const getOrCreateBotComputer = async (
    context: any,
    userId: string,
    botId: Id<"bots">,
): Promise<{ isNew: boolean; sandbox: Sandbox; sessionId: Id<"sandboxSessions"> }> => {
    const claimComputer = async () =>
        await context.runMutation(internal.sandbox.functions.claimBotComputer, {
            botId,
            timeoutMs: BOT_COMPUTER_IDLE_MS,
            userId,
        });

    let claim = await claimComputer();

    // Another caller is creating the computer: wait for it, so a parallel tool call is not refused.
    for (let waited = 0; !claim.created && !claim.sandboxId && waited < BOT_COMPUTER_START_WAIT_MS; waited += STARTING_POLL_MS) {
        await new Promise((resolve) => {
            setTimeout(resolve, STARTING_POLL_MS);
        });
        claim = await claimComputer();
    }

    const { Sandbox, SandboxNotFoundError } = await import("e2b");

    if (!claim.created) {
        if (!claim.sandboxId) {
            throw new Error("Your computer is still starting. Try again in a moment.");
        }

        let sandbox: Sandbox;

        try {
            // `connect` resumes a paused computer; without its own timeout E2B would keep it only for the 300 s default.
            sandbox = await Sandbox.connect(claim.sandboxId, {
                apiKey: E2B_API_KEY,
                requestTimeoutMs: BOT_REQUEST_TIMEOUT_MS,
                timeoutMs: BOT_COMPUTER_LIFETIME_MS,
            });
        } catch (error) {
            // Only a computer E2B says is gone is retired. Any other failure keeps its files and asks for a retry.
            if (error instanceof SandboxNotFoundError) {
                await context.runMutation(internal.sandbox.functions.closeSession, {
                    errorMessage: "Computer no longer available",
                    sessionId: claim.sessionId,
                    status: "terminated",
                });

                throw new Error("Your computer was lost. Try again to start a new one.", { cause: error });
            }

            throw new Error("Could not reach your computer. Try again in a moment.", { cause: error });
        }

        if (!(await context.runMutation(internal.sandbox.functions.activateBotComputer, { sandboxId: claim.sandboxId, sessionId: claim.sessionId }))) {
            await killBotSandbox(claim.sandboxId);

            throw new Error("Your computer was retired while it was resuming.");
        }

        await armIdleCheck(context, claim.sessionId, BOT_COMPUTER_IDLE_MS + 10_000, userId);

        return { isNew: false, sandbox, sessionId: claim.sessionId };
    }

    let sandbox: Sandbox | undefined;

    try {
        // At its lifetime cap E2B pauses the computer rather than killing it, so its files survive for the next call.
        sandbox = await Sandbox.create({
            apiKey: E2B_API_KEY,
            lifecycle: { autoResume: false, onTimeout: "pause" },
            timeoutMs: BOT_COMPUTER_LIFETIME_MS,
        });

        // Refused when the bot's computer was retired, or this claim went stale and was replaced, while
        // the sandbox was starting: then this sandbox is the extra one, and the catch below kills it.
        if (!(await context.runMutation(internal.sandbox.functions.activateBotComputer, { sandboxId: sandbox.sandboxId, sessionId: claim.sessionId }))) {
            throw new Error("Your computer was retired while it was starting.");
        }

        await armIdleCheck(context, claim.sessionId, BOT_COMPUTER_IDLE_MS + 10_000, userId);

        return { isNew: true, sandbox, sessionId: claim.sessionId };
    } catch (error) {
        // A sandbox made but not adopted by its session must not run on outside the session. Its kill
        // is best effort: a failed kill still leaves the sandbox to E2B's own lifetime cap.
        if (sandbox) {
            await killBotSandbox(sandbox.sandboxId);
        }

        await context.runMutation(internal.sandbox.functions.closeSession, {
            errorMessage: error instanceof Error ? error.message : String(error),
            sessionId: claim.sessionId,
            status: "failed",
        });

        throw error;
    }
};

/** Schedule the idle check that pauses or kills a session, and remember it on the session. */
const armIdleCheck = async (context: any, sessionId: Id<"sandboxSessions">, afterMs: number, userId: string): Promise<void> => {
    // Routed to the owner's shard: the session row lives there, so the cleanup must run there to find it.
    const cleanupFunctionId = await runAfterOnShard(context.scheduler, afterMs, internal.sandbox.cleanup.checkAndTerminateSandbox, { sessionId }, userId);

    await context.runMutation(internal.sandbox.functions.updateSession, {
        cleanupFnId: String(cleanupFunctionId),
        sessionId,
    });
};

/** A chat's computer: its own sandbox, or the bot's (`botId`), which every chat with the bot shares. */
export interface ChatComputer {
    botId?: Id<"bots">;
    isNew: boolean;
    sandbox: Sandbox;
    sessionId: Id<"sandboxSessions">;
}

/**
 * Get or create a sandbox session for the given thread.
 * Returns the E2B sandbox instance and the session ID.
 */
export const getOrCreateSandbox = async (context: any, userId: string, threadId: Id<"threads">): Promise<ChatComputer> => {
    if (!E2B_API_KEY) {
        throw new Error("E2B_API_KEY is not configured. Please set it to use sandbox features.");
    }

    // A chat that belongs to a bot with a computer shares that bot's computer, across threads.
    const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId });

    if (thread?.botId) {
        const bot = await context.runQuery(internal.bots.functions.getBotForRun, { botId: thread.botId, userId });

        if (bot?.computerEnabled) {
            // Before the computer is opened: what another chat saved there may be someone else's words (`bots/computers.ts`). A failed
            // note fails the call.
            await context.runMutation(internal.bots.computers.noteBotComputerUse, { botId: thread.botId, threadId, userId });

            return { ...(await getOrCreateBotComputer(context, userId, thread.botId as Id<"bots">)), botId: thread.botId as Id<"bots"> };
        }
    }

    // Check for existing active session
    const existingSession = await context.runQuery(internal.sandbox.functions.getActiveSession, {
        threadId,
    });

    if (existingSession?.sandboxId) {
        try {
            const { Sandbox } = await import("e2b");
            const sandbox = await Sandbox.connect(existingSession.sandboxId, {
                apiKey: E2B_API_KEY,
            });

            // Update last activity
            await context.runMutation(internal.sandbox.functions.updateSession, {
                sessionId: existingSession._id,
            });

            return { isNew: false, sandbox, sessionId: existingSession._id };
        } catch {
            // Session expired or sandbox was terminated — close it and create a new one
            await context.runMutation(internal.sandbox.functions.closeSession, {
                errorMessage: "Sandbox no longer available, creating new session",
                sessionId: existingSession._id,
                status: "terminated",
            });
        }
    }

    // Create a new sandbox
    const sessionId = await context.runMutation(internal.sandbox.functions.createSession, {
        threadId,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        userId,
    });

    const { Sandbox } = await import("e2b");
    const sandbox = await Sandbox.create({
        apiKey: E2B_API_KEY,
        timeoutMs: DEFAULT_TIMEOUT_MS,
    });

    // Update session with sandbox ID and mark active
    await context.runMutation(internal.sandbox.functions.updateSession, {
        sandboxId: sandbox.sandboxId,
        sessionId,
        status: "active",
    });

    // Schedule idle cleanup
    const cleanupFunctionId = await runAfterOnShard(
        context.scheduler,
        DEFAULT_TIMEOUT_MS + 10_000,
        internal.sandbox.cleanup.checkAndTerminateSandbox,
        { sessionId },
        userId,
    );

    await context.runMutation(internal.sandbox.functions.updateSession, {
        cleanupFnId: String(cleanupFunctionId),
        sessionId,
    });

    return { isNew: true, sandbox, sessionId };
};

/**
 * Opens the chat's computer and runs `work` on it. A bot's computer is noted once more after the work and before its result goes back
 * (`bots/computers.ts#noteBotComputerUse`): a marked chat may have flagged the bot and saved a file while a command ran, and what the
 * command read must not reach this chat's model unmarked. A failed note fails the call, so no output goes back.
 */
export const withChatComputer = async <T>(
    context: any,
    { threadId, userId }: { threadId: Id<"threads">; userId: string },
    work: (computer: ChatComputer) => Promise<T>,
): Promise<T> => {
    const computer = await getOrCreateSandbox(context, userId, threadId);
    const result = await work(computer);

    if (computer.botId !== undefined) {
        await context.runMutation(internal.bots.computers.noteBotComputerUse, { botId: computer.botId, threadId, userId });
    }

    return result;
};

const NO_OUTPUTS: SandboxOutputs = { files: [], skippedFiles: [] };

/** Snapshot the output directory before a run. A failure only means nothing is collected afterwards. */
const snapshotOutputs = async (sandbox: Sandbox): Promise<OutputSnapshot | null> => await snapshotSandboxOutputs(sandbox).catch(() => null);

/**
 * Store what the run wrote to the output directory as chat files the caller
 * (and the thread's owner) hold grants for — see `sandbox-outputs.ts`.
 */
const collectOutputs = async (
    context: ActionCtx,
    sandbox: Sandbox,
    before: OutputSnapshot | null,
    { threadId, userId }: { threadId: Id<"threads">; userId: string },
): Promise<SandboxOutputs> => {
    if (!before) {
        return NO_OUTPUTS;
    }

    return await collectSandboxOutputs(sandbox, before, async (bytes, { mediaType, name }) => {
        const { file } = await storeFile(context, new Blob([new Uint8Array(bytes)], { type: mediaType }), {
            allowedContentTypes: sandboxOutputContentTypes(),
            filename: name,
            maxSize: MAX_OUTPUT_FILE_BYTES,
            threadId,
            userId,
        });

        return file.storageId;
    }).catch(() => NO_OUTPUTS);
};

export const executeShellCommand = internalAction
    .input({
        command: v.string(),
        threadId: v.id("threads"),
        timeoutMs: v.optional(v.number()),
        userId: v.string(),
        workingDir: v.optional(v.string()),
    })
    .action(async ({ args: { command, threadId, timeoutMs, userId, workingDir }, ctx }) => {
        const startTime = Date.now();

        return await withChatComputer(ctx, { threadId, userId }, async ({ sandbox, sessionId }) => {
            try {
                const effectiveTimeout = Math.min(timeoutMs ?? MAX_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS);
                const outputsBefore = await snapshotOutputs(sandbox);

                const result = await sandbox.commands.run(command, {
                    cwd: workingDir ?? "/home/user",
                    timeoutMs: effectiveTimeout,
                });

                const stdout = truncate(result.stdout);
                const stderr = truncate(result.stderr);
                const durationMs = Date.now() - startTime;

                // Log the action
                await ctx.runMutation(internal.sandbox.functions.logAction, {
                    action: "shell",
                    command: command.slice(0, 10_000),
                    durationMs,
                    exitCode: result.exitCode,
                    sessionId,
                    stderr,
                    stdout,
                    success: result.exitCode === 0,
                });

                return {
                    exitCode: result.exitCode,
                    stderr,
                    stdout,
                    ...(await collectOutputs(ctx, sandbox, outputsBefore, { threadId, userId })),
                };
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                const durationMs = Date.now() - startTime;

                await ctx.runMutation(internal.sandbox.functions.logAction, {
                    action: "shell",
                    command: command.slice(0, 10_000),
                    durationMs,
                    sessionId,
                    stderr: errorMessage,
                    success: false,
                });

                return {
                    error: errorMessage,
                    exitCode: 1,
                    stderr: errorMessage,
                    stdout: "",
                };
            }
        });
    });

export const executeCode = internalAction
    .input({
        code: v.string(),
        threadId: v.id("threads"),
        timeoutMs: v.optional(v.number()),
        userId: v.string(),
    })
    .action(async ({ args: { code, threadId, timeoutMs, userId }, ctx }) => {
        const startTime = Date.now();

        return await withChatComputer(ctx, { threadId, userId }, async ({ sandbox, sessionId }) => {
            try {
                const effectiveTimeout = Math.min(timeoutMs ?? MAX_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS);

                const outputsBefore = await snapshotOutputs(sandbox);

                // Write the code to a temp file and execute it with Python
                const temporaryFile = `/tmp/code_${Date.now()}.py`;

                await sandbox.files.write(temporaryFile, code);

                const result = await sandbox.commands.run(`python3 ${temporaryFile}`, {
                    cwd: "/home/user",
                    timeoutMs: effectiveTimeout,
                });

                const stdout = truncate(result.stdout);
                const stderr = truncate(result.stderr);
                const durationMs = Date.now() - startTime;

                await ctx.runMutation(internal.sandbox.functions.logAction, {
                    action: "runCode",
                    command: `python3 (${code.length} chars)`,
                    durationMs,
                    exitCode: result.exitCode,
                    sessionId,
                    stderr,
                    stdout,
                    success: result.exitCode === 0,
                });

                return {
                    error: result.exitCode === 0 ? undefined : stderr || `Process exited with code ${result.exitCode}`,
                    results: stdout ? [{ type: "text" as const, value: stdout }] : [],
                    stderr,
                    stdout,
                    ...(await collectOutputs(ctx, sandbox, outputsBefore, { threadId, userId })),
                };
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                const durationMs = Date.now() - startTime;

                await ctx.runMutation(internal.sandbox.functions.logAction, {
                    action: "runCode",
                    command: `python3 (${code.length} chars)`,
                    durationMs,
                    sessionId,
                    stderr: errorMessage,
                    success: false,
                });

                return {
                    error: errorMessage,
                    results: [{ type: "error" as const, value: errorMessage }],
                    stderr: "",
                    stdout: "",
                };
            }
        });
    });

/**
 * The file `sendSecret` names, handed to the chat's owner (`chat/sent-secrets.ts`). The value is read, encrypted and stored in this
 * one action, so it never crosses a call, a job or a log: only the ciphertext leaves. The file is deleted once the value is stored.
 */
export const sendSecretFile = internalAction
    .input({
        label: v.string(),
        note: v.optional(v.string()),
        path: v.string(),
        threadId: v.id("threads"),
        toolCallId: v.string(),
        userId: v.string(),
    })
    .action(async ({ args: { label, note, path: file, threadId, toolCallId, userId }, ctx }): Promise<SendSecretOutput> => {
        const refused = (problem: SentSecretProblem): SendSecretOutput => {
            return { message: SENT_SECRET_PROBLEMS[problem], status: "not_sent" };
        };
        const safePath = sanitizePath(file);
        const target = { threadId, toolCallId, userId };
        // Before the file: a call delivered again finds it gone, though the secret was sent.
        const earlier = await ctx.runQuery(internal.chat.sent_secrets.findSentSecret, target);

        if (earlier.status !== "none") {
            return earlier.status === "sent" ? earlier : refused(earlier.status);
        }

        return await withChatComputer(ctx, { threadId, userId }, async ({ sandbox }) => {
            const read = await readSecretFile(sandbox, safePath);

            if (!read.ok) {
                return refused(read.problem);
            }

            if (label.includes(read.value) || note?.includes(read.value)) {
                return refused("exposed");
            }

            const stored = await ctx.runMutation(internal.chat.sent_secrets.storeSentSecret, {
                encryptedValue: await encryptKey(read.value, "sent-secrets"),
                label,
                ...(note !== undefined && { note }),
                ...target,
            });

            if (stored.status !== "sent") {
                return refused(stored.status);
            }

            // Best effort: a file that stays is in the person's own sandbox, and the secret has been handed over.
            await sandbox.files.remove(safePath).catch(() => undefined);

            return stored;
        });
    });

/**
 * What a file operation reports back.
 *
 * Declared here, where the action produces it, and imported by the tool that
 * consumes it. It used to live only in `chat/tools/fileOperations.ts`, which then
 * had to write `(await runAction(...)) as FileOperationResult` — and that cast
 * could not even be made, because the action's inferred return is
 * `Record<string, unknown>` and the two do not overlap. Naming the handler's
 * return type is what actually fixes it: the generated reference takes its Return
 * from the HANDLER, never from `.output()`.
 */
export interface FileOperationResult {
    bytesWritten?: number;
    content?: string;
    endLine?: number;
    error?: string;
    path?: string;
    startLine?: number;
    success: boolean;
    totalLines?: number;
}

export const executeFileOperation = internalAction
    .input({
        content: v.optional(v.string()),
        endLine: v.optional(v.number()),
        newString: v.optional(v.string()),
        oldString: v.optional(v.string()),
        operation: v.string(), // "create" | "read" | "edit" | "delete" | "list"
        path: v.string(),
        startLine: v.optional(v.number()),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .action(async ({ args, ctx }): Promise<FileOperationResult> => {
        const { operation, path: innerPath, threadId, userId } = args;
        const startTime = Date.now();

        // Path sanitization: ensure all operations stay within /home/user
        const safePath = sanitizePath(innerPath);

        return await withChatComputer(ctx, { threadId, userId }, async ({ sandbox, sessionId }) => {
            try {
                let result: FileOperationResult;

                switch (operation) {
                    case "create": {
                        if (!args.content) {
                            throw new LunoraError("BAD_REQUEST", "Content is required for create operation");
                        }

                        await sandbox.files.write(safePath, args.content);
                        result = { bytesWritten: new TextEncoder().encode(args.content).length, path: safePath, success: true };
                        break;
                    }

                    case "delete": {
                        // Use the E2B Filesystem API directly — never shell out with
                        // an interpolated path. `sanitizePath` cannot strip shell
                        // metacharacters (`"`, `$`, backticks), so a path like
                        // `foo"; rm -rf /; "bar` would survive `path.resolve` and
                        // execute as a command if interpolated into `rm -f "..."`.
                        await sandbox.files.remove(safePath);
                        result = { path: safePath, success: true };
                        break;
                    }

                    case "edit": {
                        if (!args.oldString || args.newString === undefined) {
                            throw new LunoraError("BAD_REQUEST", "oldString and newString are required for edit operation");
                        }

                        const fileContent = await sandbox.files.read(safePath);
                        const textContent = typeof fileContent === "string" ? fileContent : new TextDecoder().decode(fileContent as ArrayBuffer);

                        // Count occurrences
                        const occurrences = textContent.split(args.oldString).length - 1;

                        if (occurrences === 0) {
                            result = {
                                error: `String not found in file: "${args.oldString.slice(0, 100)}"`,
                                path: safePath,
                                success: false,
                            };
                        } else if (occurrences > 1) {
                            result = {
                                error: `String found ${occurrences} times — must be unique. Provide more context to make the match unique.`,
                                path: safePath,
                                success: false,
                            };
                        } else {
                            // Function replacement: `args.newString` comes from the
                            // model and a `$&` in it would splice the matched text
                            // back in instead of being written literally. Bound to a
                            // const first — the guard above narrows it to `string`,
                            // but that narrowing does not survive into a closure.
                            const replacement = args.newString;
                            const newContent = textContent.replace(args.oldString, () => replacement);

                            await sandbox.files.write(safePath, newContent);
                            result = { path: safePath, success: true };
                        }

                        break;
                    }

                    case "list": {
                        // Same reasoning: use the typed list API instead of `ls`
                        // with a quoted argument, which is a command-injection
                        // sink for any path containing shell metacharacters.
                        const entries = await sandbox.files.list(safePath);
                        const formatted = entries.map((entry) => `${entry.type === "dir" ? "d" : "-"} ${entry.name}`).join("\n");

                        result = {
                            content: truncate(formatted),
                            path: safePath,
                            success: true,
                        };
                        break;
                    }

                    case "read": {
                        const content = await sandbox.files.read(safePath);
                        const text = typeof content === "string" ? content : new TextDecoder().decode(content as ArrayBuffer);

                        // Apply line range if specified
                        if (args.startLine !== undefined || args.endLine !== undefined) {
                            const lines = text.split("\n");
                            const start = (args.startLine ?? 1) - 1;
                            const end = args.endLine ?? lines.length;
                            const sliced = lines.slice(Math.max(0, start), end).join("\n");

                            result = {
                                content: truncate(sliced),
                                endLine: Math.min(end, lines.length),
                                path: safePath,
                                startLine: start + 1,
                                success: true,
                                totalLines: lines.length,
                            };
                        } else {
                            result = {
                                content: truncate(text),
                                path: safePath,
                                success: true,
                                totalLines: text.split("\n").length,
                            };
                        }

                        break;
                    }

                    default: {
                        throw new LunoraError("BAD_REQUEST", `Unknown file operation: ${operation}`);
                    }
                }

                const durationMs = Date.now() - startTime;

                await ctx.runMutation(internal.sandbox.functions.logAction, {
                    action: FILE_ACTION_BY_OPERATION[operation] ?? "writeFile",
                    command: safePath,
                    durationMs,
                    sessionId,
                    success: result.success,
                });

                return result;
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                const durationMs = Date.now() - startTime;

                await ctx.runMutation(internal.sandbox.functions.logAction, {
                    action: operation === "list" ? "listDir" : "readFile",
                    command: safePath,
                    durationMs,
                    sessionId,
                    stderr: errorMessage,
                    success: false,
                });

                return {
                    error: errorMessage,
                    path: safePath,
                    success: false,
                };
            }
        });
    });

/**
 * Sanitize a file path to prevent directory traversal outside /home/user.
 */
const sanitizePath = (inputPath: string): string => {
    let raw = inputPath.trim();

    // If relative, prefix with /home/user
    if (!raw.startsWith("/")) {
        raw = `/home/user/${raw}`;
    }

    // Canonicalize via path.resolve to collapse .., //, etc.
    const normalized = path.resolve(raw);

    // Boundary check must require either an exact directory match OR a `/`
    // separator after the prefix. A bare `startsWith("/home/user")` would
    // green-light `/home/userfoo` or `/tmproot/etc/passwd` — anything sharing
    // the prefix as a literal substring.
    const inHomeUser = normalized === "/home/user" || normalized.startsWith("/home/user/");
    const inTemporary = normalized === "/tmp" || normalized.startsWith("/tmp/");

    if (!inHomeUser && !inTemporary) {
        throw new LunoraError("BAD_REQUEST", `Path must be within /home/user or /tmp. Resolved: ${normalized}`);
    }

    return normalized;
};
