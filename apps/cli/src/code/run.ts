/**
 * `neore code`: finds the agent and the keys, then opens the full-screen UI (`tui/app.ts`) or the line client below, which
 * starts `neore-host agent` on the launch directory and speaks ACP version 1 to it over its standard input and output.
 * Frames are read from the agent's standard output only; its standard error is shown, never parsed.
 * Answer text goes to standard output; tool lines, notices and permission questions go to standard error.
 */
import { resolve } from "node:path";

import type { ParsedCommand } from "../args";
import { UsageError } from "../args";
import { EXIT } from "../client";
import type { Context } from "../commands";
import { promptFrom, refuseUnusedFlags } from "../commands";
import { paint, shouldUseColor } from "../render";
import { AcpConnection, AcpError, isRecord } from "./acp";
import { describeExit, GRACE_MS, handshake, launchAgent, QUESTION_TIMEOUT_MS } from "./agent";
import { decide } from "./permission";
import type { CodeHost } from "./process";
import { agentBinaryName, findOnPath, PROVIDER_KEY_NAMES, providerKeys } from "./process";
import { Transcript } from "./transcript";
import { canUseUi, CodeApp } from "./tui/app";

/** The flags `code` uses; every flag is shared, so any other one would be dropped while a billed run starts. */
const CODE_FLAGS: ReadonlySet<string> = new Set(["agent-path", "help", "plain", "version"]);

/** What one prompt is waiting on. A new one for every prompt, so nothing carries over from the turn before. */
interface Turn {
    cancelled: boolean;
    /** The question asked of the person for this turn's permission request, while it is open. */
    question?: AbortController;
}

export const code = async (context: Context, { args, flags }: ParsedCommand): Promise<number> => {
    refuseUnusedFlags("code", flags, CODE_FLAGS, "It takes a prompt, --agent-path and --plain.");

    const { code: host, io } = context;
    const prompt = await promptFrom(context, args);

    if (!prompt && !context.stdinIsTTY) {
        throw new UsageError("No prompt given.");
    }

    const given = flags["agent-path"];
    const file = given === undefined ? findOnPath(agentBinaryName(host.platform), io.env, host.platform, host.exists) : resolve(given);

    if (file === undefined || !host.exists(file)) {
        throw new UsageError(
            given === undefined
                ? `${agentBinaryName(host.platform)} is not on the PATH. Install it, or pass --agent-path <file>. The CLI does not download it.`
                : `${file ?? ""} does not exist.`,
        );
    }

    const keys = providerKeys(io.env);

    if (PROVIDER_KEY_NAMES.every((name) => keys[name] === undefined) && !io.env["OPENAI_BASE_URL"]) {
        throw new UsageError(
            "No model key. Set ANTHROPIC_API_KEY or OPENAI_API_KEY (or OPENAI_BASE_URL for a local server). The key saved by `neore login` is not a model key and is not used.",
        );
    }

    // A person at a terminal gets the full screen; a prompt, a pipe, `--plain` and a terminal that cannot hold it get lines.
    if (!prompt && !flags.plain && host.terminal && canUseUi(context)) {
        const exitCode = await new CodeApp(context, host.terminal, { file, keys }).run();

        if (exitCode !== undefined) {
            return exitCode;
        }

        io.stderr.write("This terminal does not say what it shows, so the full-screen view is not used (see --plain).\n");
    }

    return await runSession(context, host, { file, keys, prompt });
};

const runSession = async (context: Context, host: CodeHost, options: { file: string; keys: Record<string, string>; prompt: string }): Promise<number> => {
    const { env, stderr, stdout } = context.io;
    // A question is asked only where a person can see it and answer it; every other run denies.
    const canAsk = context.stdinIsTTY && stdout.isTTY === true && stderr.isTTY === true;
    const transcript = new Transcript({
        dim: paint(shouldUseColor(stderr, env)).dim,
        hasGutter: canAsk,
        isReaderGone: () => isReaderGone,
        secrets: Object.values(options.keys),
        stderr,
        stdout,
    });
    const timers: (() => void)[] = [];
    let sessionId: string | undefined;
    let turn: Turn | undefined;
    /** The person, or a closed reader, asked for the agent to be stopped. */
    let isStopping = false;
    let isReaderGone = false;

    const cancelTurn = (): void => {
        if (turn) {
            turn.cancelled = true;
        }

        connection.notify("session/cancel", { sessionId });
    };

    /** Close the agent's input and, if it does not end in time, end it by force. */
    const endAgent = (): void => {
        agent.endInput();
        timers.push(host.after(GRACE_MS, () => agent.kill()));
    };

    const stopAgent = (): void => {
        isStopping = true;
        turn?.question?.abort("the agent is being stopped");
        agent.terminate();
        endAgent();
    };

    /** Ctrl-C: the first one in a turn cancels it, the next stops the agent, a further one ends it now. */
    const interrupt = (): void => {
        if (isStopping) {
            agent.kill();
        } else if (sessionId !== undefined && turn?.cancelled === false) {
            cancelTurn();
            transcript.note("Cancelling... press Ctrl-C again to stop the agent.");
        } else {
            stopAgent();
        }
    };

    const ask = async (params: Record<string, unknown>): Promise<unknown> => {
        const question = new AbortController();
        const cancelTimer = host.after(QUESTION_TIMEOUT_MS, () => {
            question.abort("no answer within 5 minutes, so the agent declines it");
        });

        if (turn) {
            turn.question = question;
        }

        try {
            return await decide(params, { canAsk, onInterrupted: interrupt, readLine: context.readLine, sessionId, signal: question.signal, transcript });
        } finally {
            cancelTimer();

            if (turn) {
                turn.question = undefined;
            }
        }
    };

    const connection: AcpConnection = new AcpConnection((line) => agent.write(line), {
        onNotification: (method, params) => {
            if (method === "session/update" && isRecord(params) && isRecord(params["update"])) {
                transcript.update(params["update"]);
            }
        },
        onRequest: async (method, params) => {
            if (method !== "session/request_permission" || !isRecord(params)) {
                throw new AcpError(-32_601, "method not found");
            }

            return await ask(params);
        },
    });
    const agent = launchAgent(host, env, options.file, {
        // Shown, never parsed: the agent's own diagnostics.
        stderr: (text) => {
            transcript.diagnostic(text);
        },
        stdout: (text) => {
            connection.receiveText(text);
        },
    });

    agent.closed
        .then((exit) => {
            turn?.question?.abort("the agent stopped");
            connection.close(new Error(describeExit(exit, options.file)));
            transcript.endDiagnostics();

            return exit;
        })
        .catch(() => {});

    const onReaderGone = (): void => {
        isReaderGone = true;

        if (turn?.cancelled === false) {
            cancelTurn();
        }

        stopAgent();
    };
    const restore = host.onInterrupt(interrupt);

    host.stdoutClosed.addEventListener("abort", onReaderGone, { once: true });

    const runTurn = async (input: string): Promise<number> => {
        const current: Turn = { cancelled: false };

        turn = current;

        try {
            const result = await connection.request("session/prompt", { prompt: [{ text: input, type: "text" }], sessionId });
            const meta = isRecord(result) ? result["_meta"] : undefined;

            if (isRecord(result) && result["stopReason"] === "cancelled") {
                if (!isReaderGone) {
                    transcript.note("Cancelled.");
                }

                return 130;
            }

            if (isRecord(result) && result["stopReason"] === "max_turn_requests") {
                transcript.note("The agent stopped at its limit of model calls for one message, so the work may not be finished.");

                return EXIT.error;
            }

            if (isRecord(result) && result["stopReason"] === "max_tokens") {
                transcript.note("The answer was cut off at the model's output limit.");
            }

            return isRecord(meta) && isRecord(meta["neore/turnFailed"]) ? EXIT.error : EXIT.ok;
        } finally {
            current.question?.abort("the turn ended");
            turn = undefined;
            transcript.endTurn();
        }
    };

    let exitCode: number = EXIT.ok;

    try {
        await handshake(agent, connection, options.keys);

        const created = await connection.request("session/new", { cwd: host.cwd, mcpServers: [] });
        const id = isRecord(created) ? created["sessionId"] : undefined;

        if (typeof id !== "string") {
            throw new TypeError("The agent did not open a session.");
        }

        sessionId = id;

        if (options.prompt) {
            exitCode = await runTurn(options.prompt);
        } else {
            // A session: a cancelled turn leaves it open, and the exit code is that of the session.
            while (!isStopping) {
                const line = await context.readLine("> ");

                if (line === null) {
                    break;
                }

                if (line.trim() !== "") {
                    await runTurn(line);
                }
            }
        }

        if (isStopping) {
            exitCode = isReaderGone ? EXIT.ok : 130;
        }
    } catch (error) {
        // The person (or the reader of standard output) ended it: the agent going away is the answer, not a failure to report.
        if (isStopping) {
            return isReaderGone ? EXIT.ok : 130;
        }

        if (error instanceof AcpError) {
            throw new Error(transcript.inline(error.message, 2000), { cause: error });
        }

        throw error;
    } finally {
        restore();
        host.stdoutClosed.removeEventListener("abort", onReaderGone);
        endAgent();

        await agent.closed;

        for (const cancel of timers) {
            cancel();
        }
    }

    return exitCode;
};
