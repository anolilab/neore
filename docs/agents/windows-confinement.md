# Windows confinement of the first-party agent's tools

The mechanism behind one rule of `packages/device-core/src/agent/AGENTS.md`: on Windows the first-party agent's PowerShell, and its file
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
clients, 2026-12-23". **Built since:** that case is now judged before the shell starts and refused in words, or run without the
sandbox where "Require sandbox" is off, and an administrator may add one machine-wide entry that makes it work: "Built: the clear
refusal and the machine entry".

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
second agent holding Tier B, a stuck journal, an approved folder that holds the data folder, **an approved folder the container
cannot reach** (Tier B, `reach.rs`)). That is a `SpawnError::Confinement`:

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
| standard user | `C:\work-std\proj` (the user)                   | 1 of 2 | **works** for `Set-Location` and a listing (`C:\` was not opened, and does not need to be for that; see the options section) | identical / identical                                               |
| standard user | `C:\work\proj` (an administrator)               | 0 of 2 | **fails**: `Access is denied`, `C:\work` not visible                                                                         | identical / identical                                               |

The first not-opened folder is always `C:\`, with `5 (Access is denied. (os error 5))`; `C:\Users` and `C:\Users\Public` are not
opened either. The same on Windows 11 and Windows 10, with the same counts. **So a standard user gets Tier B only for an approved
folder whose every ancestor below the drive root is one that user may change** (a folder the user made at the top of the drive), and
**not for a project in the home folder, in `Public` (a folder an administrator made there, and one the user made: both measured, see
"Standard user in a home folder: options") or in a folder an administrator made**, which is the usual place of a project. The
grant of the folder itself and the restore work (the user owns it), and the descriptor of every ancestor that was changed during a
session was restored exactly: during a session the ancestor holds one extra entry for the session's profile with `0x1000A0`, not
inherited, and on `C:\` the `AutoInherited` flag is off until the restore puts it back. The agent says why in its message ("the
shell could not enter the working folder ... [folders above the approved folder opened up for the shell: 1 of 3 (first not opened:
`C:\`: 5 ...)]"). The "Require sandbox" **off** fallback does not change it: measured in the next section, the command is refused
all the same.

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

## Standard user in a home folder: options

A design study of 2026-12-23; its numbers are below as they were. **The owner chose** (2026-12-24): D now, and C as an opt-in for
managed machines; **A is not built**, B was not recommended (see "Built: the clear refusal and the machine entry"). The study
itself changed nothing in the product. The numbers come from the same two guests as above
(Windows 11 25H2 `26200.8037` as an autologon session, Windows 10 22H2 `19045.2965` through a secondary logon from the administrator's
session, one at a time) with a **throwaway patched build, not committed**: environment switches that add capabilities at launch and
at profile creation, take the folders to open from another path (or none), and give the shell another working folder. Every case ran
as: session that ends, session that is killed, recovery at the next start, with the descriptor text of every folder it can touch
saved before and after each step (`C:\Users\Public`'s is unreadable to the standard user, the same text before and after). **All
descriptors were identical** in every case; two Windows 10 snapshots differed only because the approved folder did not exist yet
at the first one (its own new descriptor appears, no ancestor differs). **One finding on the way:** the Windows 10 diagnostic run
named an approved folder that did not exist (a mistake of the setup); its end said "the session's changes could not all be undone"
(`os error 2` on that folder), the journal stayed, and the next two starts refused Tier B ("a crashed session's changes ... could not
all be undone") until the folder existed again and the following start recovered. No descriptor was left. Whether a folder that is
removed after its approval can reach this in the product was not checked.

### Why the command fails

- **The step is PowerShell's `Set-Location`, not the process.** The wrapper's `SetCurrentDirectory` runs first and the error names the
  next step (`Set-Location ... folder visible: True ... folders above: C:\Users\<name>=True C:\Users=False C:\=False`). Inside the
  container `Directory.Exists` is true for the project and for the profile folder (after its grant) and false for `C:\Users`.
- **The check is `FILE_READ_ATTRIBUTES` on the ancestor itself, not traverse.** Measured with `CreateFileW` of one right at a time,
  inside the container: on `C:\`, `C:\Users`, `C:\Users\Public`, `C:\work` an open for attributes, traverse, list or
  `READ_CONTROL` is `ERROR_ACCESS_DENIED`, on the approved folder and the folder with the session's entry it opens. Files below
  `C:\Users` are still read and written by their full path with no entry on `C:\Users`: **the bypass-traverse privilege does apply to
  the container** (`whoami /priv` inside it: `SeChangeNotifyPrivilege` Enabled; same on both systems), so a path walk is not checked
  for traverse. Which call of the provider opens each ancestor was not traced.
- **The token.** `launcher.rs` passes no capability unless the network is "everything" (then `internetClient`, `S-1-15-3-1`).
  `whoami /groups` in the container lists the person's groups and the Low mandatory label; it does not list the package SID or
  `ALL APPLICATION PACKAGES` (not shown by it, so only their effect was seen). The effect is direct for the second: with an entry for
  `ALL APPLICATION PACKAGES` on `C:\Users` (option C) the shell entered the home folder, so the token carries that SID.
- **The default descriptors, dumped on both guests.** `C:\Users`: `SYSTEM` and `Administrators` full, `Users` and `Everyone` read and
  execute, **no entry for `ALL APPLICATION PACKAGES` or any package**. The profile folder: `SYSTEM`, `Administrators`, the person.
  `C:\`: the same plus `Authenticated Users`. A container is checked a second time against only its own SIDs (package, capabilities,
  `ALL APPLICATION PACKAGES`), so the `Everyone` and `Users` entries do not count and nothing matches.
- **Who may fix it.** An entry needs `WRITE_DAC` on the ancestor. `C:\Users` is owned by `SYSTEM` and the person has no `WRITE_DAC`
  there, so the grant of `grant_each` fails with 5 (the line in the agent's message) and the shell cannot enter.
- **A folder the person makes in `Public` fails too**: `0 of 3` opened, `Set-Location` denied, on both systems (`C:\Users\Public` is
  not the person's to change, whoever made the folder below it).
- **`C:\` is not what stops `Set-Location`.** `C:\work-std\proj` works with `C:\` unopened. **But that passing row is only
  `Set-Location` and a listing**: in a clean folder at the top of the drive (and in the home folder with the entry of option C)
  `Rename-Item`, `Remove-Item` (relative names) and `cmd /c dir` end in `Access is denied`, on Windows 10 in clean runs and on Windows
  11 in the same two steps of runs that had leftover test files. These steps were not run as an administrator, whose suites pass
  and who opens `C:\`. With the folder as the root of a drive letter (option A) rename, delete and `cmd /c dir` worked on both. The
  cause was not traced; the reading that fits is that these steps walk up to the drive root, which the container cannot open.
- **`GetFinalPathNameByHandle` of the current folder fails with 5 in every case**, option A and the passing row included, so the
  drive-root reading does not explain it. Unexplained, and not shown to be specific to a standard user (not run as an administrator).
- **The "Require sandbox" off fallback does not help.** `shell.rs` takes the fallback only for `SpawnError::Confinement`; this one
  is exit `20052` after the spawn. Measured with `fallback_unsandboxed: true` (Windows 11 only): the same refusal, the command was
  not run.

### Capabilities that Windows 11 already puts on these folders (measured, not usable)

The three entries of the system's own descriptors on Windows 11 25H2 (`C:\` `0x1000A1`, `C:\Users` `0x100021`, every profile folder
`0x100020`) are the named capabilities `isolatedWin32-volumeRootMinimal`, `-profilesRootMinimal` and `-userProfileMinimal`:
`DeriveCapabilitySidsFromName` gave exactly those SIDs. Giving them to the container would open the three folders with no
entry from us. **`CreateProcess` refuses them** (`os error 87`) from an unpackaged caller, both as `SECURITY_CAPABILITIES` of the
start and when they were also named at `CreateAppContainerProfile`; the same call accepted `internetClient` and a capability derived
from an ordinary name (`S-1-15-3-1024-...`), so the `S-1-15-3-65536` range looks reserved for packaged Win32 app isolation. **Windows
10 has none of these entries** (dumped). Not tried: giving `neore-host` a package identity, or building the token with
`NtCreateLowBoxToken`. Also: the entries grant list on `C:\` and `C:\Users` (`0x1`), which would break "the names of nothing".

### The options

**A. A drive letter for the approved folder** (`subst`-like, `DefineDosDevice`): the shell's working folder is `W:\`, a letter the
session maps to the approved folder; its only folder above is the root of `W:`, so **no folder above is changed at all** (`0 of 0`).
Measured on both systems: the home folder case passed every step of the probe line (listing, recursive listing, write, read, make
folder, rename, delete, `cmd /c dir`, `Resolve-Path`, and `Remove-Item` of a file by its real path), a sibling of the project is
`Access is denied`, a write outside is denied, descriptors identical, also after a killed session. **What this does not cover:** the
mapping was made by `subst` in the test script, outside the session, so the product's own mapping, its journal entry and its recovery
were not exercised (the `subst` mapping did survive a killed session: `W:` stayed until the script removed it); only PowerShell
built-ins and `cmd` ran, no `git` or `node`, and no direct `[IO.File]::Move` or `Delete` on a real path; the run's own temp folder
stays a real path under `C:\Users` (`<data folder>/confine/tmp-...`), so a `cd` into it still fails; on Windows 10 the mapping and the
shell shared one secondary-logon session (a drive letter belongs to a logon session). Still denied (as in every real-path case):
`Set-Location C:\Users\<name>\proj` by the real full path (a model that types `cd <real path>`) and `GetFinalPathNameByHandle`;
full-path reads, writes and listings of the real folder work.
- *Code:* a free-letter choice (not in use, not a network or removable drive); `DefineDosDeviceW` at the first grant, removal at the
  end; a journal entry for the mapping and its removal in `recover`; `ancestors::of` skipped for a mapped root; `NEORE_SHELL_CWD`
  and the launcher's folder become `W:\`; the shell and the
  file tools now name one folder two ways, so the tool text must say so or the output paths be translated; one letter per approved
  folder the shell is meant to enter. About a week with tests. *Security:* the container reaches what it reached before and nothing
  more; the mapping only renames, and a process that remaps the letter gives the container no access, because its entries are on the
  real folders. The mapping is visible to the person's other processes in that logon session (the documented behaviour of drive
  letters; not measured). *After a crash:* the mapping until sign-out or the next start's recovery, plus what the journal already
  covers. *Exact restore:* nothing above the folder is touched, so there is less to restore. *Versions:* any Windows with Tier B;
  measured on 10 22H2 and 11 25H2. *Not measured:* an approved folder on a network share, a machine with every letter taken.

**B. A junction at a folder the person owns** (`C:\neore-work\p1` to the real folder; the shell enters the junction). Measured on
Windows 11 only. The junction has a descriptor of its own that the journal's grant (by the identity of the target) never reaches, so
with only the folder above opened the shell could not see it (`folder visible: False`). With a hand-made entry for
`ALL APPLICATION PACKAGES` (`S,RA,X`, inherited) on the work folder the shell entered with no ancestor changed, **but `Remove-Item` and
`cmd /c del` were denied**, by relative and by real path: the same denial as every real-path case (the passing row), which option A
does not have (`Remove-Item` of the same file by its real path passed from `W:\`). It needs a new code path (an entry on the
reparse point itself) and leaves a junction on disk after a crash, for no gain over a real path. Not recommended.

**C. One elevated step, once: `ALL APPLICATION PACKAGES` gets `SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE` on `C:\Users`**,
this folder only (`icacls C:\Users /grant "*S-1-15-2-1:(S,RA,X)"`). Measured on both systems: the home folder case then works
(`Set-Location`, listing, write; `1 of 3` opened, `C:\` still not), and `icacls /remove` brought the `C:\Users` descriptor back
**identical** (compared as text). It is a **standing change of the machine that every container sees** (attributes and traverse of
`C:\Users`, no listing), needs an administrator and a prompt, **cannot be in the journal** (it is not the session's profile, whose
SID is new each time, so the entry must be for `ALL APPLICATION PACKAGES`) and stays after a crash until an administrator removes it
(the installer's removal must do it). `Public` and a folder in `C:\work` need their own entries, and the missing `C:\` still breaks
rename, delete and `cmd /c dir` (above). *Code:* small, an elevated helper and a probe; the cost is the product and policy decision.
*Versions:* all; measured on both.

**D. Say it, and let the setting work.** No change of what the container can reach. At the add-folder step and on the failure, name
the cause ("a standard user cannot give the sandbox access to `C:\Users`") instead of the provider's `Access is denied`, offer a folder
the person makes at the top of a drive, and make `could not enter the working folder` a `SpawnError::Confinement` so that "Require
sandbox" off runs the command unconfined with the existing note (today it is refused, measured). *Security:* none gained or lost;
the unconfined run is the person's own choice, as now. *Exact restore:* unaffected. *Effort:* small. It does not make the folder
usable (see the real-path limits above). *Versions:* all.

**Recommendation.** A, with D's wording as the answer when no letter is free or the folder is on a share; keep C as an opt-in for a
managed fleet if one asks. A is the only option measured on both systems that passed every step of the probe line without elevation
and changes no permission above the folder; it also removes the rename, delete and `cmd` failures of the real-path case, within the
limits listed under A (its own mapping, `git` and `node` are not measured). D is worth doing alone first: it is small and turns a
wrong error into a right one. **Questions for the owner:** (1) may the shell and the tool text name
the project as `W:\` while the file tools say `C:\Users\<name>\proj`, and should an administrator, for whom nothing is wrong today,
keep real paths? (2) one letter per approved folder, or only the folder the shell starts in? (3) is the real-path failure of rename,
delete and `cmd /c dir` for a standard user in a folder at the top of the drive a bug to fix now, since the passing row above looks
fine without it? (4) is C wanted for managed machines, with the removal on uninstall?

## Built: the clear refusal and the machine entry

Built 2026-12-24 after the study above: **D** (say it, and make the setting work) and **C** (one machine-wide entry, opt-in). **A (a
drive letter) is not built**: the owner decided against it. B was not recommended and was not built. The default behaviour of the
product is the same for everyone who does not run the grant, and for an administrator.

### D: the cause is named, and "Require sandbox" off works

**The rule** (`reach.rs`, plain text, tested on every platform). For each approved folder, Tier B looks at the folders above it
**after** its own grant, judged from their descriptors and not from whether the grant worked (an entry may be there already):

- **reaches**: an allow entry that applies to the folder itself (not an inherit-only one) for the session's profile or for `ALL
  APPLICATION PACKAGES`, with every right of `ancestors::RIGHTS`.
- **cannot**: the descriptor was read whole and holds no such entry.
- **unknown**: it could not be opened for reading, or a rights field is one this code does not read (never taken for "none").

The drive's root is not judged (measured: a folder at the top of a drive works with `C:\` unopened). **Blocked** is: some folder
above the root cannot. **Doubtful** is: none cannot, some are unknown. A hand-made entry counts, with the policy switch off too: a
machine where an administrator ran `icacls` by hand (option C's measured command) works today and must keep working.

**What happens.**

- **Blocked** is decided in `session::ensure` once per approved folder and kept, and `winconfine::wrap` (which has the command's
  folder) returns it as a `SpawnError::Confinement` **before the shell is started**. That is the existing path: `spawn_or_fall_back`
  refuses with the reason and the setting named ("Require sandbox" on), or runs the command without the sandbox with the note
  `[This command ran WITHOUT a sandbox: ...]` first ("Require sandbox" off). A foreground command, a background command and the
  `process` tool all start through it. A command in another approved folder that works is not affected.
- **The shell's exit `20052` is not that path, on purpose.** It is reported from inside the sandbox, and the file that proves the shell
  started is in a folder the command may delete, so a command can delete it and `exit 20052` itself. If that made the host run the
  command again without the sandbox, a confined command could choose to leave its sandbox, and the command would run twice. So the
  host runs a command unsandboxed **only on its own evidence** (the verdict above, made before the start), never on what the shell
  says. A shell that was started and exits `20052` (a **doubtful** folder: none of those above is known to lack the entry, one could
  not be judged) is refused as it was, with the cause worded (`with_confinement_report`) and without the fallback, whatever the
  setting says. A test pins it (`a_confined_command_that_forges_the_shells_failure_is_never_run_again_without_the_sandbox`).
- The words (`reach::words`, one sentence, no full stop, so the refusal and the note add their own): "the approved folder `<the
  folder the person approved>` is in a place that your Windows account cannot make reachable for the sandbox (a folder above it, such
  as the one that holds every user's home folder, can only be changed by an administrator). Choose a folder you own at the top of a
  drive, such as C:\work, or ask an administrator to allow it". **No path but the approved one** and no user's name. The shell's
  own report (the step, the folders above and whether each was visible) is kept for the cases where the cause is not known, as before.
- **When a folder is approved:** the agent's start notice (shown after "Check version") appends a shorter form (`reach::notice`: the
  desktop keeps 600 characters of that note, and the Tier B summary alone is up to about 260) for the first approved folder known to
  be blocked (`winconfine::roots_note`, Tier B only; it opens each folder above for `WRITE_DAC` and reads descriptors, and
  changes nothing). **Not done:** the settings window's own "add folder" step (`validate_roots` returns paths only
  and has no place for a note; a refusal there would also stop the folder being used with "Require sandbox" off). A question for the
  owner.
- Linux and macOS: the one edit outside Windows-only code is that `not_run_note` is given the folder, for `with_confinement_report`,
  whose other arm returns the note as it was. The library tests (535) and the agent tool, process, standalone and start tests ran
  on macOS, and the library and its tests were type-checked for Linux.

### C: the machine-wide entry (opt-in, for managed machines)

Two subcommands of `neore-host`, **Windows only, each refuses unless the process is elevated** (exit 3, nothing changed), takes no
argument, says what it changed and does nothing a second time:

```text
neore-host windows-allow-home-folders   # adds the entry to the folder that holds the home folders (C:\Users)
neore-host windows-deny-home-folders    # takes it out, and puts the descriptor back exactly
```

- **The entry:** `ALL APPLICATION PACKAGES` gets `0x1000A0` (`SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE`, `ancestors::RIGHTS`,
  the same set a session gives an ancestor) on `C:\Users` only, **not inherited**: exactly what `icacls C:\Users /grant
  "*S-1-15-2-1:(S,RA,X)"` made in the study. `icacls` shows it as `(S,X,RA)`, the descriptor as `(A;;0x1000a0;;;AC)`.
- **The record:** `C:\ProgramData\Neore\home-folders-grant.json` (the descriptor found, and the one left), in a folder made for it
  that only the system and administrators may write (the command refuses a folder that was made by anyone else, since a standard user
  may create folders in `ProgramData` and an elevated command must not read or write in one). It is written **before** the change.
  The removal does not trust it: it puts the original back only when the folder holds exactly that original plus this entry (the auto-inherited
  flag aside), so a file written by someone else cannot make the removal write a descriptor of its own. A folder changed since loses
  only this entry. With **no record** it changes nothing, says so, and prints the `icacls /remove` command if an entry for
  `ALL APPLICATION PACKAGES` is there anyway (an entry that already gives these rights is never recorded or taken out by the removal).
- **Not in any session journal:** it is machine-wide and standing; a crashed session's recovery never touches it.
- **The policy switch** (default **off**; no framework existed in `device-core`, so this reads one machine value the way `win.rs` reads
  the build number): `HKLM\SOFTWARE\Policies\Neore\Agent`, DWORD `HomeFolderGrantExpected` = `1` (only an administrator writes this
  hive). On: the app skips the failing grant for the folder that holds the home folders **when the entry is there** (so a standard user's
  start no longer tries and fails on it), and where the entry is **missing** the refusal says that the computer's policy expects it and to ask an
  administrator to run the subcommand. Off or absent: as before, with the entry counted when it is there.
- **Uninstall:** the Windows installer is per-user NSIS (`apps/desktop/electron-builder.yml`: `perMachine: false`, `oneClick: false`, no
  `include` script, no hook of our own, and the uninstaller runs without elevation), so there is **no clean hook** for a removal of a
  machine-wide change and none was invented. Before uninstalling on a computer where the grant was made, an administrator runs, from
  an elevated prompt, `"<install folder>\resources\neore-host\neore-host-x86_64-pc-windows-msvc.exe" windows-deny-home-folders`;
  without the binary, `icacls C:\Users /remove "*S-1-15-2-1"` takes out every entry for that trustee (the study measured it as
  identical for a machine that had none before). A managed fleet that grants it should also remove it in the same tool that grants it.
- **What C does not do:** it covers `C:\Users` only (`C:\Users\Public` and a folder an administrator made at the top of a drive
  need their own entries, not built), and the study's other finding stands with or without it: `Rename-Item`, `Remove-Item` by a
  relative name and `cmd /c dir` still end in "Access is denied" in a folder whose drive root the container cannot open.

### Measured on the Windows guests (2026-12-24)

The Windows 11 Pro 25H2 guest of the study (`26200.8037`, Tier B), cross-built debug binaries, one standard user (`neoretest`, an
autologon session, Tier B forced) and the administrator (`neoreadmin`, an autologon session). Windows 10 was not started again.

- **Standard user, a folder in the home folder (`C:\Users\neoretest\<folder>`), Tier B.** With "Require sandbox" on: refused before the
  shell was started, with the sentence above and the setting named; the system's "Access is denied" is not in it. With it off: the
  command ran without the sandbox, its output began `[This command ran WITHOUT a sandbox: ...]`, exit 0. The same for a folder in
  `C:\Users\Public` (the verdict was blocked: `3 of the 3 folders above ... could not be opened up`; the log does not show which of the
  folders above was the one with no entry, only that the folder was out of reach).
- **The shell's own failure** (the pre-check turned off by the test hook, so the shell started and could not enter the folder): exit
  `20052` refused with `the shell could not enter the working folder, so the command was not run: <the sentence>`, **with "Require
  sandbox" off too**: no second run (an earlier version of this ran it again; a review before the commit found that forgeable, see above). The
  descriptors of the folders above the project stayed identical.
- **Administrator, `neore-host windows-allow-home-folders`:** `Added one entry`; `icacls C:\Users` then lists `ALL APPLICATION
  PACKAGES:(S,X,RA)`; a second run said `already has an entry ... Nothing was changed`. The same command run by the standard user:
  exit 3, `this needs an administrator`, nothing changed.
- **Standard user with the entry, policy off:** the folder in the home folder worked in Tier B (`Set-Location`, a listing, a write),
  with no fallback note. The grant of `C:\Users` still failed and was counted (`2 of the 3 folders above ... could not be opened up`),
  and was no longer the cause. With the policy value `1` the grant of `C:\Users` was skipped (`1 of the 2 ...`) and the folder worked.
  With the policy value `1` and the entry removed: refused with the second sentence (`needs the machine-wide access entry ... Ask an
  administrator to run neore-host windows-allow-home-folders`).
- **`windows-deny-home-folders`:** `Put the permissions of C:\Users back exactly as they were`; the descriptor text and an `icacls
  /save` file of `C:\Users` were **identical** to the ones taken before the grant; the record was gone; a second removal changed
  nothing.
- **The grant killed at 21 moments** (0 to 400 ms after its start): after each kill the removal left `C:\Users` identical to the
  baseline. The kill came either before the change (the folder unchanged, no record to undo) or after it (the entry there, with its
  record); never a changed folder without a record. The window between the record and the change is too short to hit this way; a
  unit test puts a record there and removes it.
- **Administrator (`neoreadmin`, elevated, an autologon session), the product's default path with no grant:** `winconfine::` unit tests
  119 of 119; the whole `winconfine_windows` binary 21 of 21 in 14 s, which includes the new `machine.rs` tests against the real
  `C:\Users` (grant, a second grant, removal, a second removal: descriptor text identical) and skips the standard-user tests with a
  line that says why; `agent_windows_shell` 14 of 15, the one failure being the one the study already found (the module search
  path of Windows PowerShell 5.1), unchanged. Afterwards `C:\Users`, as text and as an `icacls /save` file, was identical to the
  snapshot taken before anything on this guest was run.

**A defect found by this and fixed before it was committed:** the first version made the grant with a plain set, which drops the list's
auto-inherited flag (`D:PAI` became `D:P`), and the removal then took out only its own entry and left the flag off: the descriptor
text differed. The grant now asks for the descriptor to read back as written (the same call the journal's restore uses), the removal
compares the lists without that flag, puts the original back with it and refuses to call it restored unless it reads back as found;
the pure tests model the store's behaviour, and the real-folder test and `tests/winconfine_windows/machine.rs` (which CI's administrators run
against the real `C:\Users`) compare the text.

**What only CI or hardware proves:** the hosted runners are administrators, so the standard-user tests (`standard_user.rs`) skip
there and say so; the machine tests (`machine.rs`) run for real on both runners and on a Windows Server 2025 whose `C:\Users`
is not the one measured here; Windows 10 and Windows 11 on ARM with a standard user were not run for D and C (the study's ARM
caveat stands); the release `neore-host.exe` (not the debug one) was not started on a guest; a real UAC prompt (a non-elevated
administrator, who probably fails like a standard user) and a group-policy-managed machine were not tried.

## Not measured

- **Tier A on x64** (the container): `processmodel.dll` is absent on 26200.8037 and no cumulative update was offered through the update
  API; installing one by hand was not tried, so whether it carries the container is open. Also not run: x64 Windows 11 Home,
  Enterprise or an Insider build, and Tier A on arm64 as a standard user.
- **ARM64 with a standard user**, and ARM64 on Windows 10: the host here is x86-64, so no ARM64 machine could be run.
- A standard user whose approved folder is under a folder the user may change (the passing row) on a machine with a managed policy.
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
