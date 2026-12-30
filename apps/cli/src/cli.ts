import type { ParsedCommand } from "./args";
import { parseCommand, UsageError } from "./args";
import { EXIT, exitCodeFor } from "./client";
import { code as codeCommand } from "./code/run";
import type { Context } from "./commands";
import {
    chat,
    doctor,
    kbList,
    kbSearch,
    kbUpload,
    login,
    logout,
    models,
    policyCheck,
    policyShow,
    reportError,
    skillsList,
    skillsRun,
    tasksCreate,
    tasksList,
    tasksRun,
    tasksStatus,
    threadSend,
    threadsList,
    threadsRm,
    threadsShow,
    threadStart,
    whoami,
    workflowsCancel,
    workflowsList,
    workflowsRun,
    workflowsShow,
    workflowsStatus,
} from "./commands";
import { computersList } from "./computers";
import usage from "./usage";

export const VERSION = "0.1.0";

export const HELP = `neore — the Neore API from your terminal

Usage: neore <command> [options]

Account
  login [--api-url URL] [--key KEY]   Save an API key (prompted, or piped on stdin)
  login --device [--api-url URL]      Sign in by code: shows a URL and a code to approve in the
                                      web app (works over SSH, opens no browser)
  logout                              Forget the saved key
  whoami                              Show the key's user and scopes
  doctor                              Check config, connectivity and the key
  usage [--days N] [--by day|model|project|skill]
                                      Replies, tokens and cost of the last 30 days (or N: up
                                      to 365, 90 by model), and what is left of today's
                                      limits. The key needs usage:read

Chat
  chat [prompt]                       Send a prompt and stream the reply;
                                      no prompt opens an interactive session
      -m, --model ID   -t, --thread ID   --no-stream   --reasoning
  code [prompt] [--plain] [--agent-path FILE]
                                      Work on the files of this folder with Neore's own coding
                                      agent (neore-host, found on the PATH). Its file tools stay
                                      inside this folder; its shell commands run in the
                                      operating-system sandbox, which limits what they can change,
                                      not what they can read (none at all if your agent.json sets
                                      allowUnsandboxed). Needs ANTHROPIC_API_KEY or OPENAI_API_KEY
                                      (or OPENAI_BASE_URL). Every action it asks to take is
                                      denied unless you answer y at the prompt (nothing is asked,
                                      and all is denied, when input or output is piped).
                                      Ctrl-C cancels the turn, again stops the agent.
                                      With no prompt, a terminal opens the full-screen view
                                      (/help there lists its keys). --plain: the view of plain
                                      lines instead, for a screen reader or a terminal the
                                      full screen does not suit
  models                              List models

Threads
  thread start [prompt] [-m MODEL] [--effort 0-100] [--wait]
  thread start [prompt] --computer ID --folder ID --agent KEY [-m MODEL] [--wait]
                                      On one of your paired computers, with the coding agent
                                      and folder you approved there (computers ls). Needs a key
                                      with computer_chats:write (--wait also :read), and the
                                      computer's own switch for API keys. What the agent asks is
                                      answered on that computer only.
  thread send <thread-id> [prompt] [-m MODEL] [--effort 0-100] [--fresh] [--wait]
                                      --fresh: clear the model's context first, as /clear
                                      in the app; the thread keeps its messages.
                                      The prompt is read from stdin when piped. Without
                                      --wait: print the thread id and exit; the run
                                      continues on the server. With --wait: block (up to 5
                                      minutes), print the reply (or JSON with --json).
                                      Exit 0 reply, 1 the run failed, 2 usage or other error,
                                      or no finished reply yet (read it later: threads show
                                      <id>); 3-6 as below. Also into a thread on a computer.
  computers ls                        Your computers, their agents and folders
  threads ls [--limit N] [--cursor C] [--all]
  threads show <thread-id>
  threads rm <thread-id> [--yes]

Skills
  skills ls
  skills run <slug> [input] [-i INPUT] [-m MODEL] [-t THREAD]

Tasks
  tasks ls
  tasks create --title T --instructions I [--criteria C] [--cron EXPR [--timezone ZONE|follow]]
               [--wait-after-run TIME]
                                      Repeat without a clock: wait TIME (90m, 2h, 1d) after each
                                      run ends, then start the next one. Not with --cron.
               [--skill ID] [-m MODEL]
               [--tools A,B] [--files ID,..] [--collections ID,..] [--rule-files ID,..]
               [--skills ID,..]       Limit what its runs may use; "" allows none. --files,
                                      --collections and --rule-files (the project's) are one
                                      limit: naming one leaves out the rest, team notes too.
               [--check-pages URL,..] [--check-chats ID,..] [--check-model]
                                      For a task that repeats: look at these when it is due and run
                                      only when something in them is new (up to 3). --check-model
                                      lets a short model call skip a change with nothing to do.
  tasks run <task-id>
  tasks status <task-id>

Workflows
  workflows ls
  workflows show <workflow-id>
  workflows run <workflow-id> [name=value ...] [-i JSON] [--wait]
                                      Inputs as name=value, or all of them as a JSON object.
                                      --wait: block (up to 10 minutes) and print the result.
                                      Exit 0 completed, 1 failed or stopped, 2 usage or other
                                      error, or not finished yet; 3-6 as below.
  workflows status <run-id>
  workflows cancel <run-id>

Knowledge base
  kb upload <file> [--type MIME]
  kb ls
  kb search <query>

Organization policy
  policy show [--org ID]              Show the policy of each organization you belong to (or one).
                                      Needs a key with the models:read scope.
  policy check <file|->               Check a policy document offline, with the rules the server
                                      applies to a save ("-" reads stdin). Exit 0: the document is valid
                                      (a warning names what would leave search on keywords); 1: invalid.
                                      Whether a save succeeds is still the server's call.

Global options
  --json            Machine-readable output (NDJSON for streams)
  --api-url URL     Override the API URL      (env NEORE_API_URL)
  --api-key KEY     Override the saved key    (env NEORE_API_KEY)
  -h, --help        Show this help
  -v, --version     Show the version

Prefer the prompt or stdin over --key: flags end up in shell history.

Exit codes: 0 ok, 1 error, 2 usage, 3 auth/scope, 4 not found, 5 rate/daily limit, 6 network.
"login --device" exits 1 when the code is denied, expired or already used (the message says which).
`;

/** A number is the exit code itself; `false` is exit 1. */
type Handler = (context: Context, command: ParsedCommand) => Promise<boolean | number | void>;

/** Commands whose generic errors exit 2 instead of 1, so 1 can mean only "the run failed". */
const RUN_FAILED_EXIT: ReadonlySet<string> = new Set(["thread send", "thread start", "workflows run"]);

const HANDLERS: Record<string, Handler> = {
    chat,
    code: codeCommand,
    "computers ls": computersList,
    doctor,
    "kb ls": kbList,
    "kb search": kbSearch,
    "kb upload": kbUpload,
    login,
    logout,
    models,
    "policy check": policyCheck,
    "policy show": policyShow,
    "skills ls": skillsList,
    "skills run": skillsRun,
    "tasks create": tasksCreate,
    "tasks ls": tasksList,
    "tasks run": tasksRun,
    "tasks status": tasksStatus,
    "thread send": threadSend,
    "threads ls": threadsList,
    "threads rm": threadsRm,
    "threads show": threadsShow,
    "thread start": threadStart,
    usage,
    whoami,
    "workflows cancel": workflowsCancel,
    "workflows ls": workflowsList,
    "workflows run": workflowsRun,
    "workflows show": workflowsShow,
    "workflows status": workflowsStatus,
};

/** Run one invocation; returns the process exit code. Never throws. */
export const run = async (argv: ReadonlyArray<string>, context: Context): Promise<number> => {
    let command: ParsedCommand;

    try {
        command = parseCommand(argv);
    } catch (error) {
        reportError(context, error);

        return EXIT.usage;
    }

    if (command.flags.version) {
        context.io.stdout.write(`${VERSION}\n`);

        return EXIT.ok;
    }

    if (command.flags.help || command.command === "help") {
        context.io.stdout.write(HELP);

        return EXIT.ok;
    }

    const handler = HANDLERS[command.command];

    if (!handler) {
        context.io.stdout.write(HELP);

        return EXIT.usage;
    }

    try {
        const result = await handler(context, command);

        if (typeof result === "number") {
            return result;
        }

        return result === false ? EXIT.error : EXIT.ok;
    } catch (error) {
        if (command.flags.json && !(error instanceof UsageError)) {
            const apiError = error as { code?: string; message?: string; requestId?: string };

            context.io.stdout.write(
                `${JSON.stringify({ error: { code: apiError.code ?? "error", message: apiError.message ?? String(error), requestId: apiError.requestId } })}\n`,
            );
        }

        reportError(context, error);

        if (error instanceof UsageError) {
            return EXIT.usage;
        }

        const code = exitCodeFor(error);

        return code === EXIT.error && RUN_FAILED_EXIT.has(command.command) ? EXIT.usage : code;
    }
};
