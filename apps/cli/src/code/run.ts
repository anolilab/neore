/**
 * `neore code`: starts `neore-host agent` on the launch directory and speaks ACP version 1 to it over its standard
 * input and output. Frames are read from the agent's standard output only; its standard error is shown, never parsed.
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
import { decide } from "./permission";
import type { AgentExit, CodeHost } from "./process";
import { agentBinaryName, agentEnvironment, findOnPath, PROVIDER_KEY_NAMES, providerKeys } from "./process";
import { Transcript } from "./transcript";

/**
 * How long an agent gets to end what it started after its input closed, before it is ended by force. It must be longer
 * than the agent's own wait for its tool commands to stop (`TOOL_STOP_WAIT`, 5 seconds, `agent/acp/turn.rs`).
 */
export const GRACE_MS = 8000;

/** After this long the agent declines a request nobody answered (`PERMISSION_TIMEOUT`, `agent/launch_policy.rs`), without telling the client. */
export const QUESTION_TIMEOUT_MS = 300_000;

/** The flags `code` uses; every flag is shared, so any other one would be dropped while a billed run starts. */
const CODE_FLAGS: ReadonlySet<string> = new Set(["agent-path", "help", "version"]);

/** What one prompt is waiting on. A new one for every prompt, so nothing carries over from the turn before. */
interface Turn {
    cancelled: boolean;
    /** The question asked of the person for this turn's permission request, while it is open. */
    question?: AbortController;
}

const describeExit = (exit: AgentExit, file: string): string => {
    if (exit.error) {
        return `Could not start ${file}: ${exit.error.code ?? exit.error.message}.`;
    }

    return exit.signal ? `The agent was ended by ${exit.signal}.` : `The agent stopped (exit code ${String(exit.code)}).`;
};

export const code = async (context: Context, { args, flags }: ParsedCommand): Promise<number> => {
    refuseUnusedFlags("code", flags, CODE_FLAGS, "It takes a prompt and --agent-path.");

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
    const agent = host.startAgent(
        options.file,
        ["agent", "--root", host.cwd, "--secrets-stdin"],
        { cwd: host.cwd, env: agentEnvironment(env) },
        {
            // Shown, never parsed: the agent's own diagnostics.
            stderr: (text) => {
                transcript.diagnostic(text);
            },
            stdout: (text) => {
                connection.receiveText(text);
            },
        },
    );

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

            return (isRecord(meta) && isRecord(meta["neore/turnFailed"])) || (isRecord(result) && result["stopReason"] === "max_turn_requests")
                ? EXIT.error
                : EXIT.ok;
        } finally {
            current.question?.abort("the turn ended");
            turn = undefined;
            transcript.endTurn();
        }
    };

    let exitCode: number = EXIT.ok;

    try {
        // The keys are the first line, before any frame: the agent reads them there and nowhere else.
        agent.write(`${JSON.stringify(options.keys)}\n`);

        const initialized = await connection.request("initialize", {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: "neore-cli", title: "Neore CLI" },
            protocolVersion: 1,
        });
        const version = isRecord(initialized) ? initialized["protocolVersion"] : undefined;

        if (version !== 1) {
            throw new Error(`The agent speaks ACP version ${String(version)}; this CLI speaks version 1.`);
        }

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
