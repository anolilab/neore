# The fetch before a new worktree

`apps/desktop/src/acp/base/`. A thread's new worktree starts from the newest commit of its branch, not from what the folder fetched last.

## Which starts fetch

`worktree-start.ts#fetchNewBase` is the one place that decides. A first start of a chat fetches, whoever began it (the person, a task, a worker), and so
does a start after one that failed before it made a branch. These do not, because they start from a certain commit:

- a chat that has a branch or a worktree already (a later session, a retry, a worktree made again from its branch);
- a fork (`baseBranch`), and another computer's work (`handoff`, which fetches its own branch);
- a move into a worktree (`move/apply.ts` calls `createWorktree` itself): the copied files belong to the folder's commit.

A server over SSH has no worktrees (the core refuses the start), so nothing is fetched there. The switch is the core's `start_from_local`, a list of folders kept
apart from the folder's opt-ins: it is no consent, so an unpair or the end of the folder's last approval does not forget it. Forgotten, the fetch would be on
again. Taking a folder off the list lets the computer reach the remote, so it needs the pairing epoch like a switch that is turned on.

## Which branch, and which commit

The project's branch for this repository, else the branch the folder is on, when `origin` has one of that name as far as the repository knows. On no branch,
or on one the remote was never told of, nothing is fetched and nothing is said.

The rule for the commit is `worktree.ts#findNewStart`, with or without a fetch: the remote's commit when the local branch is an ancestor of it, the local
branch otherwise. So commits that were not pushed are never left out. When the remote has commits that are then not in the worktree, the chat says so.

## Where the commit is recorded

In `refs/remotes/origin/<branch>`, as by the person's own fetch, and in no ref of ours. "Is this work pushed" (`commit.ts`, `rev-list --not --remotes`) and an
agent's `origin/main...HEAD` read that ref: under another name the remote's commits would count as the chat's own, and a commit from the chat would be
refused. The cost: a `--force-with-lease` without a value compares with that ref, so it can pass over commits the person has not looked at. The docs say it.
The ref moves only from the value that was read. When somebody else's fetch moved it meanwhile, theirs is used. It gets the reflog line git's own fetch writes
(git writes it in the private directory, `fetch origin: fast-forward`), so `origin/main@{1}` and `git pull --rebase` find the state before.

## How it gets into the repository

git fetches into a directory of the app's own (`handoff/private-git.ts`), with the repository's objects only to read from, so a fetch that is cut off leaves
nothing in the repository. What came whole is then placed by the core (`device-core/src/fs/git_store.rs`): the pack, its index last, and the ref with its
log line, under git's own lock file for that ref. A handoff's fetch takes the same way.

## Limits

A start waits 15 seconds (`BASE_WAIT_MS`): an ordinary fetch takes one to three, and a start that waits much longer looks stuck. The fetch itself goes on for up to
two minutes (`BASE_FETCH_MS`), because a repository that is far behind would otherwise cost every chat 15 seconds and never catch up. Both are judgements, not
measurements. A start in that time waits for the one that is under way. The limit is a race around the whole fetch, not only a deadline for git, so
something that waits for good cannot hold a start.

git leads a process group of its own (`git-group.ts`), so ssh and helpers end with it. On macOS and Linux it has the agents' lifeline and ends when the app is
gone, also after a crash; on Windows a crash leaves it running until its own end. A quit ends the whole tree on every system. So do an unpair, a withdrawn approval and either switch turned off (`session-root.ts#fetchedFolders`),
also a fetch that goes on without a start. The start itself asks for the pairing, the approval and the switch again after the fetch, before a checkout and its
branch are made. What an app that stopped was downloading is cleared when it starts (`handoff/scratch.ts#clearScratch`), not on a start's path.

A Stop goes through `WorktreeSetup.before` and ends the wait, and the fetch too when nobody else waits for it. The start then goes on from the commit that is here,
as a start does through a Stop during its checkout: a message sent meanwhile finds its agent, and without one the start is called off before the agent.
Starts at the same time in one folder share one fetch (`shared.ts`), outside the folder's lock.

## Security

An agent may be able to write the repository's config, its refs and its hooks. It must not get a program run, or a sign-in sent elsewhere, by this fetch.

| What a repository could name | What closes it |
| --- | --- |
| `core.sshCommand`, `core.gitProxy`, `core.askPass`, `core.fsmonitor`, `credential.*`, `http.*`, `protocol.*`, `include.*`, `url.*`, `remote.*.uploadpack`, `.vcs`, `.proxy` | Not on the allowlist (`settingsArePlain`): the fetch is not made, and the start is refused as it always was |
| The same, written after that check | The fetch runs in a git directory of its own (`private-git.ts`), which never reads that config |
| Another address, `ext::`, a path, another host | The address is read once and rebuilt from its parts: https, or ssh as `git`, on the hosts a commit may be pushed to. Every other protocol is off, and so are redirects |
| Hooks, in files or in config | None in the private directory, and the core writes the ref without git. (git 2.54 can only switch a config's hook off by its name, and one can be added after the names were read) |
| A link in the place of `objects`, `refs`, `logs` or any folder below them | Refused, at every part, before anything is made. See below |
| A pipe or a link in the place of a file that is copied (`shallow`; for a handoff also `info/exclude`, `info/attributes`, the index) | Opened without waiting and without following, and refused |
| Alternates | Read for objects only. Their tips are not offered to the remote (`core.alternateRefsCommand`) |
| A partial clone | No step fetches lazily (`GIT_NO_LAZY_FETCH`). When files are missing, the start goes on from the folder's commit |
| Submodules, large files | Not fetched |

**Links, and a race for them.** A sandboxed agent in a worktree may write `objects`, `refs` and `logs`, so it could put a link there between a check and a write.
The core therefore does not check and then write by path: it opens each folder without following a link, holds it open, and makes and renames files as names in
the folder it holds. A link put there since changes nothing. Windows has no such calls; there the folders are held open without sharing deletion, so none of
them can be renamed or replaced meanwhile. No window is left in this step. The git steps that make the worktree afterwards (`worktree.ts`) write by path, as
they did before this.

**A changed address.** The address is not pinned to what it was when the folder was approved. A new one on another host is not fetched from. A new one on the same
hosts is, with the person's sign-in for that host, which goes to that host and nowhere else. Its commit is used only if it holds the local branch. Whoever can
change the address can also move the repository's branches, so this gives them nothing new. With a project branch the address must also be the
project's repository.

**What is still the person's own.** Their global git settings (proxy, certificates, address rewrites, silent credential helpers), `~/.ssh/config`, known hosts and
keys. An agent in its sandbox can write none of them.

**Asking** (`silent.ts`). Nobody asked for this fetch, so nothing in it may ask the person. No terminal (a session of its own), no askpass, ssh in batch mode with
known hosts only. Batch mode does not cover a security key's touch or a smart card's PIN, so those keys are not offered. Helpers and agents are on a list of
those that answer or stay silent. `osxkeychain` and `libsecret` are not on it: the system asks when the item belongs to another build of git, or the keychain
is locked. Git Credential Manager is, on Linux only with the store `cache` or `plaintext`: its others open a window for their passphrase. ssh agents other than
OpenSSH's own are not. On Windows none is used: password managers take the pipe of OpenSSH's agent, `openssh-ssh-agent`, and its name does not say whose it is. **This is not "never":** `gh` and Git Credential Manager may keep their token in a keychain, which the system can ask to unlock when
the person locked it, and a key added with `ssh-add -c` asks at each use, which nothing outside the agent can see.
