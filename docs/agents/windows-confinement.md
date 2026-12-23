# Windows confinement of the first-party agent's tools

The mechanism behind one rule of `packages/device-core/src/agent/AGENTS.md`: on Windows the first-party agent's PowerShell, and its file
tools that change files, run confined, or refuse. The code is `packages/device-core/src/winconfine/`; the numbers below were
measured on `windows-latest` (Windows Server 2025, x64) and `windows-11-arm` (Windows 11 25H2) by a probe run that is no longer in
the repository. Every Windows claim is only as good as those two runners: both are **elevated administrators**.

## What it promises, and who asks

A tool's process may change files only in the approved folders (and its own private temp folder), read the approved folders and
the system and not the person's home, reach no network unless the person's setting is "everything", and cannot open the agent or
the person's other processes. It ends with its tree (the run's job).

Only the agent's PowerShell asks (`actions::support_for`, through `Dialect::has_windows_sandbox`); every other caller on Windows
(the chat-side `shell_run`, local MCP servers) keeps `sandbox::NO_SANDBOX`. The middle network tier is refused. Tier C (a job
object, a restricted token, low integrity) is **never** a sandbox: measured, a job blocks nothing, a limited token confines some
writes, the write-restricted variants do not start.

## The decision

`winconfine::decide` takes plain probe results and returns a tier and why; it is shown in the agent's stderr start line and in its
`initialize` answer (`_meta["neore/confinement"]`), which the desktop prints after "Check version".

| Tier | When                                                                                                                                                                                                                                                                                                                         | Mechanism                                    |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| A    | `processmodel.dll` loads from the system folder with its four exports, the build's update revision is at least the table's (`required_revision`: 26100 and 26200 `.9278`, 26300 `.9550`, 28000 `.2804`; an unknown build is not assumed), the support flags include the file deny list (`0x1`), specification 1 is available | the operating system's process container     |
| B    | Tier A is not available and an AppContainer can be named                                                                                                                                                                                                                                                                     | an AppContainer profile made for the session |
| none | neither                                                                                                                                                                                                                                                                                                                      | the tools refuse                             |

A program that never called `winconfine::configure` (it needs the launcher's path and the data folder) has no confinement.

## Tier A: the process container

The command is started with `PROC_THREAD_ATTRIBUTE_SECURITY_ENVIRONMENT` from a specification (`spec.rs`) of the approved folders
(read and write), the read-only folders, a deny list and the network. It changes no permission on the person's disk and costs about
58 ms per start (arm64). The specification is a FlatBuffer written by hand: the container asks for five fields and no other code
here reads the format. The layout is documented in the file's header, `decode` reads it back in a unit test, and it was checked once
against the schema's own compiler (including the network `allow`).

**The hole and its closure.** The container's file rule is made of paths, so a file inside an approved folder that is another name
for an outside file (a hard link made before the folder was approved) is open. The walk of the approved folders (`tree.rs`) puts
every file with **more than one name** and every **reparse point** on the deny list. The rule is "more than one name", not "a name
that leads outside": a file with two names inside the folder is denied too, since the walk sees the count and not where the other
names are (pinned by the `read_twin` row). So a workspace's linked packages are out of reach of a confined command; the file tools
still follow a link that stays inside.

**Before each command.** A link can appear between two commands. Cost: 122 ms for 6,000 files on x64 and 203 ms on arm64
(measured). **Bounds** (`tree::COMMAND_BOUNDS`, chosen, not measured): 100,000 files and folders over all approved folders and
20,000 deny entries. Over either, the command is refused with the bound named, never run without the list. A pnpm-style tree of hard
links is the case that hits the second. An object whose facts cannot be read, or a folder that cannot be listed, is denied.

**Folders that hold a link are read-only.** The list holds the names a link had _before_ the command, and the container's rule is
made of paths: measured on `windows-11-arm`, a command could rename a folder that merely contains a denied file and then read and
write the outside file through the new path. So every direct child of an approved folder that holds a denied path at any depth
(`tree::Found::read_only_folders`) is listed **read-only** in the specification, inside the read-write approved folder. Renaming it,
moving it, deleting it to put a junction in its place, or renaming anything on the way to the denied file is then a write and is
refused, the denied names can no longer change, and the files in it that have no other name stay readable (a `node_modules` is still
read and run). The agent says once per session which folders these are (a line on its standard error).

**The cost, plainly.** In Tier A a command cannot write in such a folder: no `pnpm install` inside the agent, and the agent cannot
edit a file in a folder that has hard links in it. A person can do it outside the agent, or turn off "Require sandbox". Tier B is not
affected (it grants by object, and renaming a file does not change its descriptor).

**What is denied directly in an approved folder** (a linked file or a link at its top) has no folder of its own to make read-only:
its name is on the list and an ancestor's rename cannot change it, since the ancestor is the approved folder. The matrix probes
the other moves (renaming the linked file itself, a junction at the top); a row that gets through names its spelling. The approved
folder itself cannot be renamed or moved while a command runs, whatever the confinement: the launcher and the shell hold it as their
current directory and the system refuses, so there is no row for it (the unconfined control could not be allowed either).

**What the matrix probes.** The hard link by its plain name, in a subfolder, by an 8.3 short name, by a data stream
(`::$DATA`), at the end of a path over 260 characters, and after the folder holding it was renamed (the top folder, a middle one),
moved into another, or replaced by a junction. Each is a row that names its spelling when it gets through. **Not closed by
construction:** a link a process outside the container makes inside a folder _during_ a command.

**Names the specification cannot carry.** A name that is not valid Unicode cannot be in a FlatBuffer string; a command whose
approved folder holds one on the deny list is refused with the name in the message.

## Tier B: an AppContainer with a journalled grant

A registered profile (a derived SID cannot start), one per session. The approved folders are granted `MODIFY` by a walk
(`journal.rs`), the session's own folder `<data folder>/confine/tmp-<profile>` is granted for the runs' private temp folders, and
all of it is undone at the end of the session and, after a crash, at the next start (`winconfine::recover`).

**The journal.** `<data folder>/confine/journal.json` (versioned; an unreadable or newer one is an error, never an empty journal).
Before the first change the whole plan is written in one synced write: each object's path, its **file identity** (volume serial and
index) and its **original** descriptor text, read raw. The objects are changed one by one, each on its own handle and only if it is
still what the plan saw (`journal/judge.rs#still_as_planned`); then the text each now holds is written down. Why not the system's
propagation: it followed a hard link and its undo did not restore exactly (measured).

**What recovery does with each object** (`judge::undo`; it judges what the object holds _now_):

- its original text: nothing, and it is opened **for reading only**, so an object the account may not change (a drive root, or
  `C:\Users` for a user who is not an administrator, where the grant failed) is no failure and never keeps the journal alive;
- the text the session left: the original is written back, exactly;
- something else (the person edited the permissions meanwhile): only the session's own entry is taken out, the rest stays;
- another object under the name (two files' names swapped, a link, a file with several names now): left alone and counted.

It also takes the entry out of what was made under a granted folder since (it inherited the entry and has no original). A recovery
with a failure leaves the journal and Tier B refuses with the reason; the agent's notice says so. A name that is not valid Unicode is
left off the grant (and written lossily in the journal's list of what was left out).

**The folders above an approved folder.** PowerShell's provider asks for the attributes of every folder above the one it enters,
and an AppContainer has no access to `C:\Users` (measured: `Set-Location` failed with "Access to the path 'C:\Users' is denied"
while every file inside could be read). So each ancestor up to the drive root is given exactly `SYNCHRONIZE | FILE_READ_ATTRIBUTES |
FILE_TRAVERSE` (`0x1000A0`), **not inherited**, through the same journal (`Journal::grant_each`; `ancestors.rs`). Never a listing
right, a data right, extended attributes or `READ_CONTROL`: the container learns that an ancestor exists and its attributes, and the
names of nothing in it. Network and device paths are refused. An ancestor that cannot be changed is not fatal. **Not measured:** a
user who cannot change `C:\Users`.

**One session at a time.** The session holds `session.lock` (no sharing; the system drops it when the process dies). A second agent
is refused Tier B in plain words instead of being given access the first one's end would undo; Tier A has no such limit. Two data
folders of one user are two locks: their sessions share ancestors, which is why recovery judges what an object holds.

**Bounds and limits.** 50,000 changeable objects in one grant (a journal of about 10 MB); over it the command is refused before
anything is written. The read-only folders of the policy (toolchains under the home folder) are not granted. A file moved into an
approved folder keeps its own descriptor and is unreadable (a file created there inherits the grant).

## Starting a command

`neore-host confine-run <launch file>` (`launch.rs` writes the file, `launcher.rs` runs it): the standard library cannot carry the
container's attribute, and a failure of the container's calls should cost one command. The file (JSON: the mechanism, the program,
its arguments and environment, the folder) lives in `<data folder>/confine/launch/`, a folder the policy keeps out of every approved
folder (checked again before anything is granted). The launcher creates the tool **suspended**, puts it in a job of its own and
fails closed if it cannot, resumes it, waits and exits with its code. Its own codes (`0xE0000001` to `0xE0000007`) are in the file's
header; `0xE0000007` is "started but its result could not be had", never a 0 that would read as success.

**The signal that the shell is up.** A named event of the agent cannot be opened from inside, so inside the confinement the shell
creates a file in the run's private folder (`NEORE_SHELL_STARTED_FILE`). The host latches it once seen, looks every 5 ms until
then, and a shell that exited with neither of its two "not run" codes ran the command however the file went missing.

**Entering the folder.** The wrapper goes to the run's folder itself (`NEORE_SHELL_CWD`: `SetCurrentDirectory`, then
`Set-Location`) unless it is already there. A shell that cannot exits `20052` with one line on standard error (the step, the folder,
what it could see, the error); `20051` stays "could not signal its start". The two travel through `powershell::Launch`; the shell
module knows neither number.

## When the confinement cannot be set up

`support()` says Available from the tier alone, so a run can still fail to be confined when it starts (a project over a bound, a
second agent holding Tier B, a stuck journal, an approved folder that holds the data folder). That is a `SpawnError::Confinement`:

- "Require sandbox" **on**: the command is refused, with the reason and the setting named.
- "Require sandbox" **off** (`SpawnSpec::fallback_unsandboxed`): the command runs without the sandbox, with a cleared environment,
  and its output begins with `[This command ran WITHOUT a sandbox: ...]`. This is the only path on which a command meant for the
  sandbox runs unconfined.

## Tests and CI

The pure parts (decision, specification round trip, descriptor text, ancestor list, the walk on a fake and a real tree, the journal
against a fake store with a crash injected at every step and the person's edits, swaps and links during a session, command-line
quoting) run on every platform. `tests/winconfine_windows/` (feature `windows-confinement-tests`, one test thread) runs the probe
table against both tiers with an unconfined control of every row, the late link, the 5.1 wrapper, a cancel, the refusals, the
launcher's errors and a killed session that is recovered. CI: the job `device-core-windows-confinement` on `windows-latest`
(`NEORE_EXPECT_TIER=appcontainer`) and `windows-11-arm` (`NEORE_EXPECT_TIER=container`, which also makes the container's tests a
failure instead of a skip).

## Not measured

The container on an x64 Windows 11 client and on Windows 10; a user who is not an administrator (neither runner); the network
`On` tier in both tiers (the specification's `allow` and the `internetClient` capability are written from the schema, not
exercised; in Tier B it is internet only); a long-lived container reused across commands; antivirus and policy on a managed machine;
the leftover entry a junction made inside a folder may keep after recovery (the strip changes a link itself and ignores a refusal
there).
