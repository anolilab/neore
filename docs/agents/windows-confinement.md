# Windows confinement of the first-party agent's tools

The mechanism behind one rule of `packages/device-core/AGENTS.md`: on Windows the first-party agent's PowerShell, and its file
tools that change files, run confined, or refuse. The code is `packages/device-core/src/winconfine/`; the numbers below were
measured on `windows-latest` (Windows Server 2025, x64) and `windows-11-arm` (Windows 11 25H2) by a probe run that is no longer in
the repository. Both runners are **elevated administrators**. The section "Measured on x64 clients, 2026-12-23" adds an x64
Windows 11 Pro and an x64 Windows 10 Pro machine, each as an administrator **and as a standard user**; its result for the standard
user changes what Tier B can promise (see "The folders above an approved folder").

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
names of nothing in it. Network and device paths are refused. An ancestor that cannot be changed does not stop the grant, **but for
a user who is not an administrator it stops the command**: measured, such a user cannot change `C:\Users`, so `Set-Location` into
any approved folder below it fails with "Access is denied" and the command does not run. The numbers are in "Measured on x64
clients, 2026-12-23".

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

## Measured on x64 clients, 2026-12-23

Two virtual machines on a Linux host (hardware virtualisation, 4 cores, 8 GB each, run one at a time), unactivated, Defender's
real-time protection on and untouched, no `pwsh`, 8.3 names on. The image's setup disk (`D:`), installer disc (`E:`) and a mapped
drive `Z:` (a disconnected share) were present at first; the runs called "clean" below had `Z:` removed (both machines), and on
Windows 11 also the letters `D:` and `E:`. **Windows 11 Pro 25H2, build 26200.8037** (the installer's own build; two scans through
the update API installed one platform update and then found no update) and **Windows 10 Pro 22H2, build 19045.2965**. Each had a local
administrator and a local standard user (member of `Users` only, medium integrity). The test binaries were cross-built on Linux for
`x86_64-pc-windows-msvc` with the commands and features of the CI jobs (debug). The debug `neore-host.exe` the suites launch started
and printed its usage once the Visual C++ runtime was installed. The release `neore-host.exe` (`--no-default-features --features agent`,
as the bundle script builds it) was cross-built and its import table read; it was **not started** on a guest. Nothing was changed in
the product. Everything below ran in the person's **interactive session** (see limit 1).

**The decision.** Both machines decide **Tier B**, for the same reason in the agent's own words: `processmodel.dll did not load: 126`.
The file is not in `System32` on Windows 11 Pro 26200.8037, so the build table's revision (`26200` needs `.9278`) is not even
reached. Why Windows Update offered no cumulative update was not investigated, and installing one by hand (the untried way to
Tier A on x64) was not tried. The AppContainer profile was made for both accounts on both machines. **Tier A has therefore still not
been run on x64** (the container's tests were skipped, not passed).

**`winconfine_windows` (13 tests, one thread, `NEORE_EXPECT_TIER=appcontainer`).**

| Machine and account                                          | Passed | What failed                                                                                       |
| ------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------- |
| Windows 11, administrator                                    | 13/13  | none, 21 s (a confined command takes 1.4 to 2.3 s, a Windows PowerShell start alone 1.4 to 1.6 s) |
| Windows 11, administrator, image as installed (mapped drive) | 9/13   | four tests whose output is exact: a stderr line from the mapped drive (limit 3), 612 s            |
| Windows 10, administrator                                    | 13/13  | none, 18 s                                                                                        |
| Windows 11, standard user                                    | 7/13   | six: every test whose approved folder is below `C:\Users\neoretest` (limit 2), 617 s              |
| Windows 10, standard user                                    | 7/13   | the same six, 607 s                                                                               |

The suite's own ACL check ("leaves the folders as they were") passed in both administrator runs. A hand-made snapshot of the
descriptor text of `C:\`, `C:\Users`, `C:\Users\Public`, both home folders, `C:\work`, `C:\work-std` and `C:\home` taken before and
after each whole phase was **identical** in all four runs (a standard user cannot read some of those descriptors; the unreadable
ones read the same before and after).

**The agent suites (`agent_windows_*`, as the `device-core` job runs them).**

| Suite   | Windows 11 / 10, administrator                                              | Windows 11 / 10, standard user                                                                                                                                                                                   |
| ------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| paths   | 4/4                                                                         | 4/4                                                                                                                                                                                                              |
| speed   | 1/1 (a start takes 1.35 to 1.61 s on Windows 11, about 1.2 s on Windows 10) | 1/1                                                                                                                                                                                                              |
| shell   | 14/15                                                                       | 14/15                                                                                                                                                                                                            |
| process | 9/10                                                                        | 8 passed, 1 failed, **1 hung** (`the_desktops_taskkill_ends_the_agent_and_everything_it_started`; ended by hand after 18 min on Windows 11 and by a 7-minute limit on Windows 10; it passes as an administrator) |

The failures that are not about confinement: `a_tool_windows_powershell_5_1_searches_only_the_system_module_folders` fails on both
machines and both accounts: the tool's Windows PowerShell 5.1 searches `C:\Users\<name>\Documents\WindowsPowerShell\Modules` **first**
although the tool sets `PSModulePath` to the system's two folders (expected `C:\Program Files\WindowsPowerShell\Modules;
C:\WINDOWS\System32\WindowsPowerShell\v1.0\Modules`). `a_same_user_process_without_privileges_cannot_open_the_agent_...` fails as an
administrator because its unprivileged probe process dies at start with `0xC0000142` (no report is written), and as a standard user
because the test asserts the probe's token lists the Administrators group, which an account that is not one never has.

### The folders above an approved folder, for a user who cannot change `C:\Users`

Answered by a probe that runs one confined PowerShell (`Set-Location` into the approved folder, then a listing) through the real
`shell::run_with`, forced into Tier B, followed by a session that is killed with its journal in place and then recovered. "Opened" is
the agent's own line `folders above the approved folder opened up for the shell: N of M`.

| Account       | Approved folder (who owns it)                   | Opened | `Set-Location` and the listing                                                                                               | Descriptors after the end / after a killed session and its recovery |
| ------------- | ----------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| administrator | `C:\Users\neoreadmin\proj`                      | 3 of 3 | works                                                                                                                        | identical / identical                                               |
| administrator | `C:\Users\Public\neore-proj`                    | 3 of 3 | works                                                                                                                        | identical / identical                                               |
| administrator | `C:\work\proj`                                  | 2 of 2 | works                                                                                                                        | identical / identical                                               |
| standard user | `C:\Users\neoretest\proj` (the user)            | 1 of 3 | **fails**: `Access is denied`, folders above: `C:\Users\neoretest` visible, `C:\Users` and `C:\` not; the command is not run | identical / identical                                               |
| standard user | `C:\Users\Public\neore-proj` (an administrator) | 0 of 3 | **fails**: `Access is denied`, `C:\Users\Public` not visible                                                                 | identical / identical                                               |
| standard user | `C:\work-std\proj` (the user)                   | 1 of 2 | **works** (`C:\` was not opened, and does not need to be)                                                                    | identical / identical                                               |
| standard user | `C:\work\proj` (an administrator)               | 0 of 2 | **fails**: `Access is denied`, `C:\work` not visible                                                                         | identical / identical                                               |

The first not-opened folder is always `C:\`, with `5 (Access is denied. (os error 5))`; `C:\Users` and `C:\Users\Public` are not
opened either. The same on Windows 11 and Windows 10, with the same counts. **So a standard user gets Tier B only for an approved
folder whose every ancestor below the drive root is one that user may change** (a folder the user made at the top of the drive), and
**not for a project in the home folder, in `Public` (measured with a folder an administrator had made there; a folder the user makes
there was not measured) or in a folder an administrator made**, which is the usual place of a project. The
grant of the folder itself and the restore work (the user owns it), and the descriptor of every ancestor that was changed during a
session was restored exactly: during a session the ancestor holds one extra entry for the session's profile with `0x1000A0`, not
inherited, and on `C:\` the `AutoInherited` flag is off until the restore puts it back. The agent says why in its message ("the
shell could not enter the working folder ... [folders above the approved folder opened up for the shell: 1 of 3 (first not opened:
`C:\`: 5 ...)]"). It was not measured what the "Require sandbox" **off** fallback does with this failure, because the probe ran
with the fallback off.

### Other measured limits (what a repeat of this has to know)

1. **Tier B needs an interactive window station.** Started from the ssh service's session (session 0), every confined PowerShell
   ends in 0.1 s with `0xC0000142` (`STATUS_DLL_INIT_FAILED`) (measured as the administrator, with the launcher's path written both
   as a drive path and as `\home\...`); the same binaries in the logged-on user's session pass. The agent is started by the desktop in that session, so this is no product path, but a headless or
   remote start of `neore-host agent` on Windows gets no working Tier B.
2. **The standard user's failure is `C:\Users`** (table above); `C:\Users` is owned by the system and a standard user has no right to
   change its descriptor, so `ancestors.rs`'s grant on it can never succeed for that user.
3. **A disconnected mapped network drive breaks the shell's output.** With one persistent mapping present (`Z:` to a share that was
   not reachable), the confined Windows PowerShell 5.1 writes an `InitializeDefaultDrives` error of the `FileSystem` provider ("Attempting to perform the InitializeDefaultDrives operation
   on the 'FileSystem' provider failed.") to standard error; the tool output then carries a `#< CLIXML` block next to the real output, the
   command still exits 0, and four tests that compare the exact output fail. Removing the mapping from the session made the next run
   clean (13/13). On Windows 10, with the setup disk `D:` and the installer disc `E:` present and no mapping, the run was clean
   too; on Windows 11 the error stayed after `D:` and `E:` were removed while the mapping was still there. So the mapping is the cause
   and the two extra letters are not (shown on Windows 10 only). Not measured: a mapping that is connected, a USB drive that is
   removed while the shell runs.
4. **The C runtime on a clean Windows.** As built for these measurements (the link as it stood on `t3/host-agent`, with the default
   dynamic runtime), the debug `neore-host.exe` that the suites launch failed with `0xC0000135` on the clean Windows 11 until the
   Visual C++ x64 runtime was installed, and the release build's import table lists `VCRUNTIME140.dll`. The clean Windows 10 also
   lacked `vcruntime140.dll`, but the binary was not run there before the install. A freshly installed Windows 10 or 11 does not have
   that DLL. At that time a search of `.github`, `host-bundle.mjs`, `electron-builder.yml`, `apps/desktop/package.json` and the
   crate's `Cargo.toml` found no `crt-static`, no `RUSTFLAGS` and no Visual C++ redistributable for `neore-host.exe`, while the
   dictation helper's build (`apps/desktop/scripts/build-dictation-helper.mjs`) already linked the static runtime. The change that
   links the runtime statically for `neore-host.exe` and fails the build if it still imports the runtime DLLs (PR #1435) changes
   this link; it was **not** run on these machines, and that a real binary passes its check is shown by CI only.
5. The suite's launcher path is the build's `CARGO_BIN_EXE_neore-host`, a Linux path when cross-built; the binaries were put at the
   same path under `C:\` (`\home\<user>\...` is the system drive), which `configure` accepted. A native build has no such need.

### Repeating this

On a Linux host with hardware virtualisation: a Windows 10 and a Windows 11 virtual machine with a remote shell service, a local
administrator and a local standard user (made with `New-LocalUser`: the `net user` command with a password longer than 14 characters
asks a console question, which stopped the unattended setup on Windows 11, and answered through a pipe it made no account on Windows 10); cross-build the test binaries (`--no-default-features --features windows-confinement-tests --test winconfine_windows`
and `--features agent --test agent_windows_*`) and `neore-host.exe` for `x86_64-pc-windows-msvc`; install the Visual C++ runtime;
remove any mapped drive; run each suite **in the interactive session** (a scheduled task with an interactive logon type for the
administrator; for the standard user an autologon session, or a secondary logon from the administrator's session when the autologon
does not take) with the variables of the CI job; write the descriptor text of the folders above before and after.

## Not measured

- **Tier A on x64** (the container): `processmodel.dll` is absent on 26200.8037 and no cumulative update was offered through the update
  API; installing one by hand was not tried, so whether it carries the container is open. Also not run: x64 Windows 11 Home,
  Enterprise or an Insider build, and Tier A on arm64 as a standard user.
- A folder the standard user makes under `C:\Users\Public` (the measured one was an administrator's).
- **ARM64 with a standard user**, and ARM64 on Windows 10: the host here is x86-64, so no ARM64 machine could be run.
- The "Require sandbox" **off** fallback for the standard user's failure, and a standard user whose approved folder is under a
  folder the user may change (the passing row) on a machine with a managed policy.
- The network `On` tier in both tiers (the specification's `allow` and the `internetClient` capability are written from the schema,
  not exercised; in Tier B it is internet only); a long-lived container reused across commands.
- Antivirus other than Defender's default, and group policy on a managed machine; no exclusion or policy was set on either machine.
- The cost of an AppContainer start alone and of the 6,000-file walk: no test reports them. Only whole commands were timed
  (1.2 to 2.9 s in Tier B, the longest being the first command of a session, which also grants; against 1.2 to 1.6 s for a Windows
  PowerShell start with no confinement).
- The leftover entry a junction made inside a folder may keep after recovery (the strip changes a link itself and ignores a refusal
  there).
- A standard user who signs in at the desktop on Windows 10 (the account there ran through a secondary logon from the
  administrator's session); on Windows 11 it was a real autologon session.
