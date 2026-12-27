# Windows confinement of the first-party agent's tools

The mechanism behind one rule of `packages/device-core/src/agent/AGENTS.md`: on Windows the first-party agent's PowerShell, and its file
tools that change files, run confined, or refuse. The code is `packages/device-core/src/winconfine/`; the numbers below were
measured on `windows-latest` (Windows Server 2025, x64) and `windows-11-arm` (Windows 11 25H2) by a probe run that is no longer in
the repository. Both runners are **elevated administrators**. The numbers, the machines they were measured on (an x64 Windows 11 Pro
and an x64 Windows 10 Pro, each as an administrator **and as a standard user**) and the study of the standard user's case are in
[windows-confinement-measurements.md](windows-confinement-measurements.md), history; what follows is what holds.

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
any approved folder below it fails with "Access is denied" and the command does not run. The numbers are in the measurements file.
That case is judged before the shell starts and refused in words, or run without the sandbox where "Require sandbox" is off, and an
administrator may add one machine-wide entry that makes it work: "Standard user in a home folder".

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
launcher's errors, a killed session that is recovered, the machine entry against the real `C:\\Users` and (skipped on the hosted
administrators) the standard user's cases; 24 tests in all. CI: the job `device-core-windows-confinement` on `windows-latest`
(`NEORE_EXPECT_TIER=appcontainer`) and `windows-11-arm` (`NEORE_EXPECT_TIER=container`, which also makes the container's tests a
failure instead of a skip).

## Standard user in a home folder: the cause is named, and an opt-in entry

Tier B opens every folder above an approved folder for the container, which needs the right to change that folder's permissions. A
standard user has it only on folders they own, so a project in their home folder (`C:\Users` is the system's) cannot be entered: the
shell fails with "Access is denied" and the command does not run (numbers: the measurements file). The owner chose to **name that cause**
and let "Require sandbox" off work (D), and to offer **one opt-in machine entry** for managed computers (C). A drive letter for the folder
(A) is not built; a junction (B) was not recommended. Nothing changes for an administrator or for anyone who does not run the grant.

### D: the cause is named, and "Require sandbox" off works

**The rule** (`reach::judge`, over a `Store`, so it is tested on every platform with a fake). For one approved folder, from the
**current** descriptors of the folders above it, read when a command starts (a handful of reads, never kept from an earlier command: an
administrator's entry, or its removal, is seen at the next command without restarting the agent):

- A folder **reaches** when an allow entry that applies to the folder itself (not an inherit-only one) for the session's profile or for
  `ALL APPLICATION PACKAGES` has every right of `ancestors::RIGHTS`. A folder inside another approved folder has that folder's grant.
- It does not when the descriptor was read whole and holds no such entry (**cannot**), or **could not be judged** (unreadable, or a rights
  field this code does not read): what cannot be shown to work is not tried. Where this account may change a folder's permissions it counts
  before the session has (the start notice and the add-folder note, which run before any session).
- The drive's root is not judged (measured: a folder at the top of a drive works with `C:\` unopened). Any other folder that does not
  reach **blocks** the approved folder. A hand-made entry counts, with the policy switch off too.

**What happens.**

- A blocked folder is refused **before the shell is started**, in the Tier B arm of `launch::wrap`, right after the session's grant
  (`session::entry_problem`): a `SpawnError::Confinement`, which is the existing path. `spawn_or_fall_back` refuses with the reason and the
  setting named ("Require sandbox" on), or runs the command without the sandbox with the note `[This command ran WITHOUT a sandbox: ...]`
  first ("Require sandbox" off). A foreground command, a background command and the `process` tool all start through it; a command in
  another approved folder that works is not affected.
- **The shell's exit `20052` is never that path, on purpose.** It is reported from inside the sandbox, and the file that proves the
  shell started is in a folder the command may delete, so a command can delete it and `exit 20052` itself. If that made the host run the
  command again without the sandbox, a confined command could choose to leave its sandbox, and it would run twice. The host runs a
  command unsandboxed only on **its own evidence** (the verdict above, made before the start). A shell that was started and exits `20052`
  is refused with the cause worded when the verdict explains it (`winconfine::entering_note`), whatever the setting says; the test
  `a_confined_command_that_forges_the_shells_failure_is_never_run_again_without_the_sandbox` pins it (the command runs once).
- **The words** (`reach::words`, one sentence with no full stop, so the refusal and the note add their own): "the approved folder
  `<the folder the person approved>` is in a place that your Windows account cannot make reachable for the sandbox (a folder above it,
  such as the one that holds every user's home folder, can only be changed by an administrator). Choose a folder you own at the top of a
  drive, such as C:\work, or ask an administrator to allow it". **No path but the approved one**, and no user's name. The shell's own
  report is kept where the cause is not known, as before.
- **When a folder is approved:** the agent's start notice (shown after "Check version") appends a shorter form (`reach::notice`) for the
  first approved folder that is blocked. The desktop keeps 600 characters of it, so `winconfine::notice` composes the whole and a test
  holds the longest summary, a 100-character folder and each cause under 600; the note is left out while a recovery is incomplete (every
  command is refused then). The settings window's add-folder step shows the same note under the folder (`rootNotes` in the settings view,
  Windows only, `engine::root_notes`); the folder is added all the same.
- Linux and macOS: the one edit outside Windows-only code is that `not_run_note` is given the folder, for `entering_note`, whose other
  arm returns the note as it was; the settings view has no `rootNotes` there.

### C: the machine-wide entry (opt-in, for managed machines)

Two subcommands of `neore-host`, **Windows only, each refuses unless the process is elevated** (exit 3, nothing changed), takes no
argument, says what it changed and does nothing a second time:

```text
neore-host windows-allow-home-folders   # adds the entry to the folder that holds the home folders (C:\Users)
neore-host windows-deny-home-folders    # takes it out, and puts the descriptor back exactly
```

- **The entry:** `ALL APPLICATION PACKAGES` gets `0x1000A0` (`SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE`, `ancestors::RIGHTS`,
  the same set a session gives an ancestor) on `C:\Users` only, **not inherited**: what `icacls C:\Users /grant "*S-1-15-2-1:(S,RA,X)"`
  made in the study. `icacls` shows it as `(S,X,RA)`, the descriptor as `(A;;0x1000a0;;;AC)`. It fixes `Set-Location`, a listing and a
  write; rename, delete and `cmd /c dir` still fail without access to `C:\`, and `C:\Users\Public` or an administrator's folder at the
  top of a drive need their own entries (not built).
- **Its folders come from the machine's settings, never from the environment.** A process of the same user can set `ProgramData`,
  `PUBLIC` and `SystemDrive` for itself, and these commands run with an administrator's rights. The folder that holds the home folders
  is `ProfilesDirectory` and the record's parent is `ProgramData`, both read **unexpanded** from `HKLM\...\ProfileList` and expanded
  with the real system drive only (`win::profiles_folder`, `win::program_data_folder`, `winpath::expand_system_drive`; relocated profiles
  work). The system's own known-folder call was tried first and is **not** used: it expands `%SystemDrive%` from the process's
  environment (measured: with the variable changed, it failed). Measured with `ProgramData`, `PUBLIC`, `SystemDrive` and
  `ALLUSERSPROFILE` all overridden in an elevated prompt: the record and the entry went where the system says.
- **The record:** `ProgramData\Neore\home-folders-grant.json`, the descriptor found before the change, written **before** it, in a folder
  made for it, atomically, with owner `BA`, a list only the system and administrators have, and an OWNER RIGHTS entry that leaves the
  owner no more than reading the permissions, inherited by what the folder will hold (`PRIVATE_FOLDER`). A folder of that name that was
  there before is judged by what it is now and refused when it is a link, when its owner is not the system or the administrators
  (`dacl::trusted_owner`: **no one else's SID, the administrator who runs the command included**, since a process of theirs that is not
  elevated could have made it) or when its list gives access to anyone else (`dacl::only_trusted_access`). A `ProgramData` that lets
  users replace what is in it is refused too (`dacl::others_can_replace`; the real descriptor of the guests is a test case). Each
  refusal says which check failed and prints the owner or the list it found.
- **The removal does not trust the record.** It puts the original back, flags and all, only when the folder holds that original plus our
  entry, or the original without the list's auto-inherited flag (what an interrupted restore leaves: the restore is two writes, and a
  retry finishes it); it checks the folder reads back as found before it deletes the record. A folder changed since loses only our entry.
  An entry someone took out by hand leaves no entry and no record. With **no record** it changes nothing, says so, and prints the
  `icacls /remove` command if an entry for `ALL APPLICATION PACKAGES` is there anyway.
- **Neither command runs while a Tier B session holds the folder.** A live session's own entry is on `C:\Users` (a profile's SID with
  exactly these rights); a grant or removal then would record or restore a descriptor that includes it, and could not give back the
  baseline. The commands say so and change nothing: end the agent, start it once so it recovers, and run them again. (The other way out,
  recording the descriptor without the session's entry, was larger and was not taken.)
- **Not in any session journal:** it is machine-wide and standing; a crashed session's recovery never touches it.
- **The policy switch** (default **off**; `device-core` had no managed-policy convention, so this reads one machine value the way `win.rs`
  reads the build number): `HKLM\SOFTWARE\Policies\Neore\Agent`, DWORD `HomeFolderGrantExpected` = `1`. On: the app skips the failing
  grant for the folder that holds the home folders **when the entry is there**, and where it is **missing** the refusal says the
  computer's policy expects it and to ask an administrator to run the subcommand. Off or absent: as before, with an entry counted when it
  is there.
- **Uninstall:** the Windows installer is per-user NSIS (`apps/desktop/electron-builder.yml`: `perMachine: false`, no `include` script,
  and the uninstaller runs without elevation), so there is **no hook** for removing a machine-wide change, and none was invented (a
  per-machine installer is a separate plan). Before uninstalling on a computer where the entry was made, an administrator runs, from an
  elevated prompt, `"<install folder>\resources\neore-host\neore-host-x86_64-pc-windows-msvc.exe" windows-deny-home-folders`; without
  the binary, `icacls C:\Users /remove "*S-1-15-2-1"` takes out every entry for that trustee.

### E: the NUL entry (opt-in, a second machine-wide step)

Three more subcommands of `neore-host` (**Windows only**; the first two refuse unless the process is elevated, exit 3, nothing changed):

```text
neore-host windows-allow-nul             # the entry and its record, nothing else; it lasts until the next restart
neore-host windows-allow-nul --persist   # also a copy of the host and a boot task that puts the entry back
neore-host windows-allow-nul --reapply   # what the task (or a startup script) runs: the entry back, only with a valid record
neore-host windows-deny-nul              # takes the task, the entry, the record and the copy out again
neore-host windows-nul-status            # what is in place; no administrator needed
```

Exit codes of `windows-allow-nul`: 0 done (or already in place), 1 failed, 2 usage, 3 not elevated, **4 an entry that gives the same rights is
there and this program has no record of making it** (made by hand, or its record was lost): nothing was changed, nothing was made and nothing
survives a restart, so a script that wants the entry can tell. An entry made by hand is never removed by `windows-deny-nul`.

- **Why.** The NUL device's own list has no entry for `ALL APPLICATION PACKAGES`, so **no AppContainer** can open `NUL` (measured on both
  guests, the system's own AppContainer programs included). In Tier B that makes `cmd`'s `> nul` print `Access is denied.`, every `git`
  call exit 128 (`could not open '/dev/null'`) and every child started with std's `Command::output()` fail (std opens `NUL` for the
  child's input). Numbers: [windows-confinement-measurements.md](windows-confinement-measurements.md), "The NUL step".
- **The entry:** `(A;;0x1201bf;;;AC)`, appended to the device's discretionary list, nothing else. `0x1201bf` is exactly what Everyone has on
  the device: read and write data (and append), attributes, extended attributes, `FILE_EXECUTE` (0x20, which a device that is not a program
  makes no use of), `READ_CONTROL` and `SYNCHRONIZE`; not `WRITE_DAC`, `WRITE_OWNER` or `DELETE`, no generic bit, no inheritance. The
  device discards what is written and reads as an empty file, so the entry gives a container no data and no way to change anything; what it
  widens is **which processes can open the device: every AppContainer of the computer**, which is why it is an administrator's decision.
  It is never made at install or at first run.
- **Lost at every restart.** `\Device\Null` is made again by the kernel at boot (measured: the list is the default afterwards, with the
  task disabled). **By default nothing puts the entry back**: `windows-allow-nul` says so, and the computer's management can: a startup
  script (a group policy startup script, Intune or SCCM) that runs `windows-allow-nul` or `windows-allow-nul --reapply` as the system.
  `--reapply` adds the one entry **only if the record exists and is valid**; with none it changes nothing and exits 1 with a line that says
  why. Example for a startup script (the host in a folder only administrators can write):

    ```text
    "C:\Program Files\Neore\neore-host.exe" windows-allow-nul
    ```

- **`--persist`** makes that part itself, and is **off by default** (see "Endpoint products"): it copies the host into the record's folder,
  `ProgramData\Neore\neore-host-nul.exe` (owner `BA`, system and administrators only, links refused: the `private_folder` checks the
  home-folder record has), synced, and registers the task **`Neore NUL access`** from XML (by `schtasks.exe` by its whole path under
  `System32`, without `/F`, read back): at start, as the system (`S-1-5-18`, highest privileges, no battery condition, one minute at most),
  it runs that copy with `windows-allow-nul --reapply`. A task of that name that is not this program's is refused, not replaced.
  **The copy is taken from the program that was started**, with no check of its bytes: run `--persist` from a copy of the host that only
  administrators can write, never from the per-user install folder (the desktop installs per user, where a standard user could replace the
  file before an administrator ran it, and the system would then run it at every boot). The copy is why the task does not run the installed
  program: a standard user could replace that one later. Run `--persist` again after an update to refresh the copy (it says so when it does).
- **Order and undo.** Allow: the record (the list found, written first), the entry, then with `--persist` the copy, then the task; any
  failure after the entry was added by this run takes the entry, the copy and the task this run made out again. Deny: **the task, the
  entry, the record, the copy**: once the task is gone nothing puts the entry back, and nothing runs the copy without the task; a removal
  that stops in between is finished by running it again. A second `deny` with no record and no task still removes a copy left behind, and a
  task of ours that has no record (it can only fail at every start) is deleted too. The entry is taken out with `without_exact` (the one
  `0x1201bf` entry for the trustee, no flags): any other entry stays, **a broader one made by hand included**, and "exactly as they were"
  is said only when the list then reads as the record's text. With **no record nothing on the device is touched**, and an entry made by
  hand is named, not removed (a restart removes it). The list is read and written as `DACL_SECURITY_INFORMATION` only: the full descriptor
  carries a label (`S:AI(ML;;NW;;;LW)`) that the text helpers would take for an entry, so any text with an owner, group or label is refused.
- **Policy** (default off): `HKLM\SOFTWARE\Policies\Neore\Agent`, DWORD `NulAccessExpected` = `1`. `windows-nul-status` then exits 1 when the
  entry is missing. Nothing else reads it.
- **The agent's text.** `powershell::DESCRIPTION` says git does not run in the sandbox; that was **measured in Tier B only**. The toolkit reads
  once, when it is built (`powershell::git_in_sandbox`), whether the tier is Tier B and whether the device has an entry that gives the container
  those rights (read without an administrator): Tier B without the entry keeps the sentence, Tier B with it says git runs and the programs of
  its Unix runtime (`sh`, `ssh`, hooks, filters, `gpg`) do not, and any other tier (Tier A, or none) says neither (`description`). An
  administrator who runs the step while the agent runs is seen at its next start.
- **What it does not cure.** Those programs (MSYS) fail on a **second** denial, in the container's own named-object folder
  (`NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-...)`): measured with the entry in place, `sh.exe` still fails to start. A hook,
  a filter, `ssh` or `gpg` still cannot run in Tier B.
- **Status** shows three states per item and never turns "cannot look" into "absent": the entry is readable by anyone, but a standard user
  cannot read the task's registry key or the record's folder **when they are there** (access denied), so those two read "cannot be told
  without an administrator"; a task that is not there reads "not registered" (the key does not exist), and an administrator sees the record's state.
- **Endpoint products.** On Windows 11 26200 with Defender on, an **unsigned release build** of the host ran `windows-allow-nul` with the
  task once and was then reported as `Behavior:Win32/Persistence.A!ml` (the program, the task file and its registry key): the file could not be
  run or copied again, the task's copy included (last result `0x800700E1`). A debug build of the same code in the same flow was not flagged. The
  program the administrator ran from is quarantined when that happens, which in the field is the app's own host. Not known: why that build
  and not the other, whether a signed build is spared, and what a managed computer's other products do. **That is why the task is opt-in
  (`--persist`) and the default is the entry and its record only**; treat `--persist` as unfit for a fleet until a signed build has run on a
  managed computer.
- **CI.** The test on the real device (`nul_access::allow`, a confined `> nul`, the tool's text, the re-apply, `nul_access::deny`) and the
  command line without `--persist` run on the hosted runners, which are thrown away (the precedent is `machine.rs`). The task and the copy are
  made in a test only with `NEORE_NUL_TASK_TEST=1`, on the guests, or by the manual workflow below with a signed build. Their behaviour on
  the hosted images is not verified.
- **Uninstall:** as for the home folders, by hand: `neore-host windows-deny-nul` before removing the app; without the binary,
  `schtasks /Delete /TN "Neore NUL access" /F` (if there is a task) and a restart.

#### Running the NUL step with a signed build (`.github/workflows/windows-nul-signed.yml`)

A workflow that only the owner starts, by hand (`workflow_dispatch`; never on a push, a pull request or a schedule). It builds the
release host as `host-bundle.mjs` does for Windows x64 (the import check included), signs it, and runs the step on a `windows-latest`
runner with that file, to produce the evidence this section asks for before `--persist` is offered to anyone: a signed build, and what
Defender makes of it.

```text
gh workflow run windows-nul-signed.yml -f sign=true -f persist=false     # entry only, signed build
gh workflow run windows-nul-signed.yml -f sign=true -f persist=true      # also --persist, its boot task and the unsigned control
gh workflow run windows-nul-signed.yml -f sign=false                     # the unsigned build, as a control
```

`ref` (default `main`) is a 40-digit commit SHA or the name of an **existing branch** (for an unsigned control, an existing tag too). A
short SHA, `refs/pull/5/head`, `main/status` and anything else is refused before any checkout. The `resolve` job (which checks out and
runs nothing of the ref) turns it into one full SHA, and the build, the signature and the tests all use that SHA, not the ref.
**A signed run (`sign=true`) must be dispatched from `main` and its SHA must be a commit `main` already contains** (the GitHub compare
API, `identical` or `behind`; any other answer, or an error, refuses it). The environment's branch policy judges the branch the workflow
runs from and says nothing of `ref`, so this rule is the workflow's own. The `sign` job repeats it as its first step, after the
approval, with the SHA the `resolve` job gave (and checks that both jobs agree the run signs): a commit taken off `main` while the job
waited, or an old run started again, is refused, and an API error is a refusal. **An unsigned control (`sign=false`) holds no secret, but
it runs the ref's code on a runner whose Rust cache is scoped by the ref the workflow runs from**, and `main`'s cache is restored in jobs
that hold secrets. So a control of a commit that is on `main` may be dispatched from `main`; a control of any other commit must be
dispatched **from that branch** (`gh workflow run ... --ref <branch>`, never from `main`) and builds exactly that branch's commit at the
moment of the dispatch; anything else is refused. The run's name shows the mode, the ref and the commit of the workflow file, and the
pending `sign` job is named with the full SHA it would sign.

- **What the owner creates, once, by hand.** The environment **`windows-signing`** (Settings, Environments) with required reviewers, and in
  it the secrets **`WINDOWS_SIGNING_CERT_BASE64`** (the `.pfx`, base64) and **`WINDOWS_SIGNING_CERT_PASSWORD`**. No value is in the
  repository. Only the `sign` job reads them, after a reviewer approves it; with either empty the job writes why to its summary and fails
  (it never falls back to the unsigned file). The timestamp server is the workflow's `TIMESTAMP_URL` (`http://timestamp.digicert.com`);
  change it there if the certificate's issuer names another. `signtool verify /pa` passes only for a certificate that chains to a root the
  runner trusts (one from a public CA does; a self-signed one does not, and the job fails at that step). **The certificate route is
  undecided.** A downloadable `.pfx` is often no longer issued for a code-signing certificate (since 2023 the key must sit on a hardware
  token or in a cloud HSM), so the secrets above may never exist in that form; nothing signs until a certificate does, and no cloud
  signing service is wired in here.
- **Jobs.** `resolve`, then `build` (the Rust toolchain is pinned to a version, so the signed build can be reproduced; prints the commit and
  the SHA-256 the reviewer approves, and passes the hash on) then `sign` (first the on-main check above; then it checks that the downloaded
  file is exactly one `neore-host.exe` whose SHA-256 is the build's, and fails on a mismatch before the certificate is touched. **That
  hash check only catches a file changed or swapped after the build** (the artifact, its storage); the build job made the hash too, so
  against a hostile build it says nothing, and there the controls are the on-main rule and the reviewer reading the commit. The
  certificate is then imported to the runner's store without the exportable flag, which only stops a tool that honours it, and the file
  deleted at once. The store's thumbprints are read before the import, and right after the signing, before anything else runs on the
  runner (the upload action included), every certificate the `.pfx` added (the chain too) is removed with its key in an `always()` step
  that fails the job if one is left; the certificate is never uploaded; no Harden Runner agent runs in this job) then `test`, which runs the
  host under test from a folder of administrators on `windows-latest`: it records Windows, Defender (signatures, real-time protection,
  behavior monitor, exclusions), reads the NUL device's list **before and prints it without asserting it** (hosted images differ, and
  this is itself the measurement), then `windows-nul-status`, `windows-allow-nul`, a confined `cmd /c "echo hi > nul"` and the confined
  git check (the suite's `with_the_entry_a_confined_git_makes_a_repository_and_a_commit` with `NEORE_NUL_GIT_WORK`), `windows-deny-nul`,
  and the list again, which must equal the first. With `persist` it also runs `--persist`, starts the task once by hand, and removes
  everything; then it runs the suite's own `NEORE_NUL_TASK_TEST=1` test as an **unsigned control** (that test starts the unsigned debug
  host the test build made, not the signed file). A last `always()` step takes the entry, the task, the copy and the record out and checks
  the list is back. The host files (`neore-host-unsigned`, `neore-host-signed`) live one day and a last job deletes them once `test` is done
  (it is the one job with `actions: write`), so a signed build does not stay downloadable on a public repository. Two consequences: a
  reviewer who approves **more than a day after the build** finds the unsigned file gone, and the `sign` job fails at the download (it fails
  closed; start a fresh dispatch); and "Re-run failed jobs" after the delete job has run fails at the download too, for the same reason.
- **The tier.** The test reads the decision (`DECISION ...`, not asserted: `NEORE_EXPECT_TIER` is unset). If the image has no process
  container or no AppContainer access, the summary says "could not test" for the confined checks; that is a limit of the runner and not a
  result about the entry. With a tier and the entry in place, a failing redirect or git is a failure of the workflow.
- **What a result means.** The summary ends with a verdict. **Signed build, no Defender detection, real-time protection and the behavior
  monitor on, no exclusion of the host's folder, and the confined git check passing is the evidence this section asks for from a hosted
  runner**; any of those missing is named, and the run is then not that evidence. **A detection is a finding to record** (build, signature
  version, what was flagged, whether it fell in the signed pass or the control) in [windows-confinement-measurements.md](windows-confinement-measurements.md)
  ("The NUL step"), not a failure of the workflow; a quarantined host also cannot run `windows-deny-nul`, in which case the cleanup deletes the
  task by name and says so.
- **What it cannot be.** A hosted runner is not a managed computer: it has Microsoft's image defaults, no group policy and no second endpoint
  product. A pass there does not replace the run on a managed computer that `--persist` still needs. The workflow was not dispatched when it
  was written: the PowerShell, the `GetKernelObjectSecurity` read of the device and the signing steps have not run yet, so the first dispatch
  is itself a test of the workflow. What was checked without a Windows runner: `actionlint`, `zizmor`, the bash steps with `shellcheck`, and
  `apps/desktop/src/windows-nul-signed-workflow.test.ts`, which parses the file (triggers, permissions, the environment, the order of the
  sign steps, the removal before the upload) and **runs the two bash steps that decide which commit may be signed against a stub `gh`**
  (each compare answer, an API error, a wrong branch); the PowerShell was only read, and its rules (the hash comparison, the removal of the
  certificates, reading each certificate again from the store before asking for its private key, which the certificate cmdlets of
  PowerShell 7 do not report on what they return) are pinned by text, not run.

### What is not shown

- The hosted runners are administrators, so the standard-user tests (`standard_user.rs`) skip there and say so; the machine tests
  (`machine.rs`) run for real on both runners. Windows 10 and Windows 11 on ARM with a standard user were not run for D and C, the release
  `neore-host.exe` (not the debug one) was not started on a guest, and neither were a real UAC prompt (a non-elevated administrator
  probably fails like a standard user) or a group-policy-managed machine.

## What was measured, and where

The dated measurements (the two x64 clients, the standard user's table, the limits a repeat has to know), the study of the options and
the run of D and C on the guests are in [windows-confinement-measurements.md](windows-confinement-measurements.md), history. What was
**not** measured is listed there too.
