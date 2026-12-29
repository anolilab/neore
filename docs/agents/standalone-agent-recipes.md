# Launching `neore-host agent` from another ACP client

`neore-host agent` speaks ACP version 1 on its standard input and output, so any client that can start an agent program
can drive it. A recipe depends on what the client can configure, not on which client it is. Pick the section that
matches what yours can do; if none does, the client cannot launch it (the last section).

The launch rules (folders, sandbox and network, approvals, what is trusted and what is refused) are in
`neore-host agent --help`; this page holds only what a client author has to configure. What the agent writes is checked
from outside by `packages/device-core/tests/agent_conformance.rs`, a second client written from the protocol's schema
(`tests/fixtures/acp_agent_frames.json`, the subset of it that this agent writes today) that refuses any line on standard
output that is not a frame that schema accepts.

## What every client has to do

- **Name the folders at launch.** One `--root <absolute folder>` per folder. The working directory the client sends in
  `session/new` must be inside one of them, or the session is refused.
- **Answer `session/request_permission`.** Every write, edit and command asks, and so does a read of a file that looks
  like it holds secrets. A client that has no such method, answers with anything but the allow option, or does not
  answer within 300 seconds refuses the call: the tool does not run. A client that answers every request with "allow"
  has made that choice for the person.
- **Show why a turn ended.** The answer to `session/prompt` names a `stopReason`, and the agent does not write it into its
  text. Tell the person about `max_turn_requests` (the 50 model calls of one prompt are used; another prompt goes on) and
  `max_tokens` (the answer was cut off), or the turn looks finished when it is not.
- **Give the agent a model key**, by one of the two ways below. Names: `ANTHROPIC_API_KEY` (and `ANTHROPIC_BASE_URL`),
  `OPENAI_API_KEY` or `OPENAI_BASE_URL` for an OpenAI-compatible or local server, `NEORE_AGENT_MODEL` for a model id the
  provider does not list.

## A client that launches an agent by command and arguments, and sets its environment

| Setting     | Value                                                                           |
| ----------- | ------------------------------------------------------------------------------- |
| Command     | the path of `neore-host`                                                        |
| Arguments   | `agent`, `--root`, the project folder (add `--root` and a folder for each more) |
| Environment | `ANTHROPIC_API_KEY` (or the variable of the provider in use), set to the key    |

The agent reads the key from its environment and says so once on standard error: on macOS a command the agent runs may
be able to read that environment, and removing the key afterwards does not hide it. Use the next recipe when the key
must not be there.

## A client that cannot write the first line of standard input

`--secrets-stdin` keeps the keys out of the environment: they arrive as the first line of standard input, one JSON
object of names and values (`{"ANTHROPIC_API_KEY":"…","NEORE_AGENT_MODEL":"…"}`). The agent then ignores key- and
token-named variables (`*_API_KEY` and the like) in its environment, **but still reads every other setting from it**,
a base URL included. So a base URL in the client's environment decides where the key from the line is sent: set it
deliberately, or put `ANTHROPIC_BASE_URL` (or `OPENAI_BASE_URL`) in the line too, where it takes precedence.

Most clients cannot write that line, so launch a small program that writes it and then hands the client's input to
the agent. On macOS and Linux with `bash`, keep the line in a file only you can read (`chmod 600`) that holds exactly
that one line **ending in a newline** (without it the client's first frame joins the keys line and the agent exits 2
with "the first line of standard input is not an object of keys"). Command `bash`, arguments:

```text
-c
exec "$2" agent --root "$3" --secrets-stdin < <(exec 2>/dev/null; cat "$1"; exec cat)
bash
<key file>
<path of neore-host>
<project folder>
```

`exec` makes the agent itself the process the client launched, so the client sees its exit and the end of its output
at once, whether the agent exits or is killed. (A pipeline such as `{ cat file; cat; } | neore-host agent …` does not:
the shell then waits for the second `cat`, which waits for the client's input, and the client sees neither the exit nor
the end of output.) The small `cat` that feeds the agent ends when the client closes its input. On Windows write the
same steps as a program or script of your own (print the line, then copy standard input to the agent and exit when the
agent does); that recipe is not tested there.

## A client that shows no permission prompt

Nothing that asks runs, and the model is told the person declined. A client that answers `session/request_permission`
with "method not found" gets the refusal at once; one that never answers holds the turn for 300 seconds on each call,
then the call is refused. Tools that never ask (`list`, a read of an ordinary file) still work. Use the client's approval
setting where it has one; do not work around it.

## A client that cannot launch an agent by command

A client that only offers agents it ships, or that connects to an agent by address, cannot start this one. That is the
client's change to make, not the agent's, and nothing here works around it.

## Checking a recipe

Start the client, open a session in the project folder, ask it to create a file, and answer the permission request once
with allow. Then ask again and answer with reject: the second file must not exist. Standard error should show the sandbox
or key notice you expect and nothing else.
