/** The person's paired computers: what can be started there, and threads whose agent works on one (`/computer-chats`). */
import type { computerFlags, Flags, ParsedCommand } from "./args";
import { UsageError } from "./args";
import { ApiError } from "./client";
import { clientFor } from "./client-for";
import type { Context, Page } from "./commands";
import { formatTable, oneLine, outsideText, paint, printJson, shouldUseColor, writeReply } from "./render";
import { pollUntil, requireThreadId, THREAD_EXIT, withReadLaterHint } from "./runs";

interface ComputerRun {
    error: { code: string; message: string } | null;
    status: string;
    streamId: string;
    text: string | null;
    threadId: string;
}

interface ComputerSent {
    messageId: string;
    streamId: string;
    threadId: string;
}

const RUN_LIVE: ReadonlySet<string> = new Set(["accepted", "running"]);
const WAIT_MS = 5 * 60 * 1000;

const reportRun = (context: Context, run: ComputerRun): number => {
    const { red } = paint(shouldUseColor(context.io.stderr, context.io.env));

    if (run.status === "done") {
        return THREAD_EXIT.ok;
    }

    if (run.status === "waiting_on_person") {
        context.io.stderr.write(`${red("error:")} the agent is waiting on a person. Answer it in the Neore window on that computer.\n`);

        return THREAD_EXIT.other;
    }

    if (RUN_LIVE.has(run.status)) {
        context.io.stderr.write(`${red("error:")} no finished reply yet (${run.status}). Find it in the app, in thread ${run.threadId}.\n`);

        return THREAD_EXIT.other;
    }

    context.io.stderr.write(`${red("error:")} the run ended in failure (${run.error?.code ?? run.status}). ${oneLine(run.error?.message ?? "")}\n`);

    return THREAD_EXIT.failed;
};

/** One send, for a new thread (`/computer-chats`) or into one (`threadId`). The agent answers there, so `--wait` asks how it stands until it has. */
const post = async (context: Context, flags: Flags, threadId: string | undefined, body: Record<string, unknown>): Promise<number> => {
    const client = await clientFor(context, flags);
    const path = threadId === undefined ? "/computer-chats" : `/computer-chats/${encodeURIComponent(threadId)}/messages`;
    const sent = await withReadLaterHint(
        threadId,
        client.request<ComputerSent>("POST", path, { body, retryAmbiguous: false }).then((answer) => requireThreadId(answer, 202)),
    );

    if (!flags.wait) {
        if (flags.json) {
            printJson(context.io, { messageId: sent.messageId, streamId: sent.streamId, threadId: sent.threadId });
        } else {
            context.io.stdout.write(`${sent.threadId}\n`);
        }

        return THREAD_EXIT.ok;
    }

    // At once and apart from the reply, so an interrupted wait still leaves the ids to follow.
    context.io.stderr.write(`thread ${sent.threadId}, run ${sent.streamId}\n`);

    const runPath = `/computer-chats/${encodeURIComponent(sent.threadId)}/runs/${encodeURIComponent(sent.streamId)}`;
    const run = await pollUntil(context, async () => await client.request<ComputerRun>("GET", runPath), {
        isOver: ({ status }) => !RUN_LIVE.has(status),
        maxMs: WAIT_MS,
    });

    if (flags.json) {
        printJson(context.io, run);
    } else if (run.status === "done" && run.text) {
        writeReply(context.io.stdout, run.text);
    }

    return reportRun(context, run);
};

export const startOnComputer = async (
    context: Context,
    flags: Flags,
    { agent, computer, folder }: NonNullable<ReturnType<typeof computerFlags>>,
    prompt: string,
): Promise<number> => {
    if (flags.effort !== undefined) {
        throw new UsageError("A thread on a computer takes no --effort.");
    }

    return await post(context, flags, undefined, {
        agentKey: agent,
        computerId: computer,
        folderId: folder,
        ...(flags.model !== undefined && { model: flags.model }),
        prompt,
    });
};

/** What a computer answers a key or a thread that is not for it: the refusal that came first says more. */
const NOT_FOR_IT: ReadonlySet<string> = new Set(["insufficient_scope", "not_found"]);

/**
 * Sends into a thread that runs on a computer, after `POST /chat` failed with `first`: it said so, or the key may not use it at all, and then the thread can be
 * either. Any other failure stands, and so does the first one where the thread turns out not to be on a computer.
 */
export const sendOnComputer = async (
    context: Context,
    flags: Flags,
    { first, prompt, threadId }: { first: unknown; prompt: string; threadId: string },
): Promise<number> => {
    const code = first instanceof ApiError ? first.code : undefined;
    const isThere = code === "host_thread_read_only";

    if (!isThere && code !== "insufficient_scope") {
        throw first;
    }

    // Judged before anything is sent there, where they would be dropped without a word.
    if (flags.fresh || flags.model !== undefined || flags.effort !== undefined) {
        throw isThere ? new UsageError("A thread on a computer takes no --fresh, -m or --effort: its agent keeps its own context and settings.") : first;
    }

    try {
        return await post(context, flags, threadId, { prompt });
    } catch (error) {
        throw !isThere && error instanceof ApiError && NOT_FOR_IT.has(error.code) ? first : error;
    }
};

export const computersList = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    const page = await client.request<
        Page<{
            agents: { agentKey: string; agentLabel: string; folderId: string; folderLabel: string }[];
            id: string;
            name: string;
            online: boolean;
            startsFromKeys: boolean;
        }>
    >("GET", "/computers");

    if (flags.json) {
        printJson(context.io, page);

        return;
    }

    const table = formatTable([
        ["COMPUTER", "NAME", "STATE", "AGENT", "FOLDER", "FOLDER NAME"],
        ...page.data.flatMap(({ agents, id, name, online, startsFromKeys }) => {
            const reachable = online ? "online" : "offline";
            const state = startsFromKeys ? reachable : "off for keys";

            return agents.length === 0
                ? [[id, name, state, "-", "-", "-"]]
                : agents.map(({ agentKey, folderId, folderLabel }) => [id, name, state, agentKey, folderId, folderLabel]);
        }),
    ]);

    context.io.stdout.write(outsideText(context.io.stdout, table));
};
