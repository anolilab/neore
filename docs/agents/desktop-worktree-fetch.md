# The fetch before a new worktree

`apps/desktop/src/acp/base/`. A thread's new worktree starts from the newest commit of its branch, not from what the folder fetched last.

## Which starts fetch

`worktree-start.ts#fetchNewBase` is the one place that decides. A first start of a chat fetches, whoever began it (the person, a task, a worker), and so
does a start after one that failed before it made a branch. These do not, because they start from a certain commit:

- a chat that has a branch or a worktree already (a later session, a retry, a worktree made again from its branch);
- a fork (`baseBranch`), and another computer's work (`handoff`, which fetches its own branch);
- a move into a worktree (`move/apply.ts` calls `createWorktree` itself): the copied files belong to the folder's commit.

A server over SSH has no worktrees (the core refuses the start), so nothing is fetched there. The switch is `startFromLocal` in the folder's
`folderFeatures`: named for what it takes away, so a settings file without it has the fetch on. Setting it back to `false` lets the computer reach the
remote again, so it needs the pairing epoch like a switch that is turned on.

## Which branch, and which commit

The project's branch for this repository, else the branch the folder is on, when `origin` has one of that name as far as the repository knows. On no branch,
or on one the remote was never told of, nothing is fetched and nothing is said.

The rule for the commit is `worktree.ts#findNewStart`, with or without a fetch: the remote's commit when the local branch is an ancestor of it, the local
branch otherwise. So commits that were not pushed are never left out. When the remote has commits that are then not in the worktree, the chat says so.

## Where the commit is recorded

In `refs/remotes/origin/<branch>`, as by the person's own fetch, and in no ref of ours. "Is this work pushed" (`commit.ts`, `rev-list --not --remotes`) and an
agent's `origin/main...HEAD` read that ref: under another name the remote's commits would count as the chat's own, and a commit from the chat would be
refused. The cost: a `--force-with-lease` without a value compares with that ref, so it can pass over commits the person has not looked at. The docs say it.
The ref moves only from the value that was read. When somebody else's fetch moved it meanwhile, theirs is used.

## Limits

15 seconds (`BASE_FETCH_MS`): an ordinary fetch takes one to three, and a start that waits much longer looks stuck. It is a judgement, not a measurement. It
fits many times into the seven minutes a message waits for a start in a worktree. git leads a process group of its own (`git-group.ts`), so ssh and helpers end
with it at the deadline, at a Stop, and when it is done. A Stop goes through `WorktreeSetup.before`, and the start is called off before a checkout is made: one
made without the fetch would be what the chat's next session goes on in. Starts at the same time in one folder share one fetch (`shared.ts`), outside the
folder's lock; it ends with the last start that waits for it.

## Security

An agent may be able to write the repository's config, its refs and its hooks. It must not get a program run, or a sign-in sent elsewhere, by this fetch.

| What a repository could name | What closes it |
| --- | --- |
| `core.sshCommand`, `core.gitProxy`, `core.askPass`, `core.fsmonitor`, `credential.*`, `http.*`, `protocol.*`, `include.*`, `url.*`, `remote.*.uploadpack`, `.vcs`, `.proxy` | Not on the allowlist (`settingsArePlain`): the fetch is not made, and the start is refused as it always was |
| The same, written after that check | The fetch runs in a git directory of its own (`private-git.ts`), which never reads that config |
| Another address, `ext::`, a path, another host | The address is read once and rebuilt from its parts: https, or ssh as `git`, on the hosts a commit may be pushed to. Every other protocol is off, and so are redirects |
| Hooks, in files or in config | None in the private directory. The ref is written from such a directory too (`recordTracking`): git 2.54 can only switch a config's hook off by its name, and one can be added after the names were read |
| `refs/remotes/origin` as a link to elsewhere | Refused |
| Alternates | Read for objects only. Their tips are not offered to the remote (`core.alternateRefsCommand`) |
| A partial clone | No step fetches lazily (`GIT_NO_LAZY_FETCH`). When files are missing, the start goes on from the folder's commit |
| Submodules, large files | Not fetched |

**A changed address.** The address is not pinned to what it was when the folder was approved. A new one on another host is not fetched from. A new one on the same
hosts is, with the person's sign-in for that host, which goes to that host and nowhere else. Its commit is used only if it holds the local branch. Whoever can
change the address can also move the repository's branches, so this gives them nothing new. With a project branch the address must also be the
project's repository.

**What is still the person's own.** Their global git settings (proxy, certificates, address rewrites, silent credential helpers), `~/.ssh/config`, known hosts and
keys. An agent in its sandbox can write none of them.

**Never asking** (`silent.ts`). No terminal (a session of its own), no askpass, ssh in batch mode with known hosts only. Helpers and agents are on a list of those
that answer or stay silent. `osxkeychain` and `libsecret` are not on it: the system asks when the item belongs to another build of git, or the keychain is
locked. ssh agents other than OpenSSH's own are not either. What is left: `gh` and Git Credential Manager may keep their token in a keychain, which the system
can ask to unlock when the person locked it; and a key added with `ssh-add -c` asks at each use, which nothing outside the agent can see.
