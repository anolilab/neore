# Windows confinement: measurements and the option study (history)

**History, dated 2026-12-23 to 2026-12-25.** The mechanism, the rules and the reasons are in
[windows-confinement.md](windows-confinement.md); this file keeps the numbers they were chosen from, and what was run on which machine.
Read it to repeat a measurement or to see why an option was taken or left. Where it disagrees with the other file, the other file wins:

- The study's finding that the "Require sandbox" off fallback "does not help" is **superseded**. It failed because the shell's exit code was
  not treated as a sandbox failure; today a folder the sandbox cannot reach is refused **before** the shell starts, and with the setting off
  the command runs without the sandbox, with the note first. The shell's own exit `20052` is still never a reason to leave the sandbox
  (a confined command can print it).
- The owner chose **D** (the cause named, the setting working) and **C** (the opt-in machine entry); **A is not built**; B was not recommended.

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

## The study: standard user in a home folder, and its options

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

## Measured on the Windows guests, 2026-12-24 (D and C built)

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

### Second round, after review (same guest, 2026-12-24)

The code changed after a review (the verdict judged again at every command and an unjudgeable folder counts as blocked; the elevated
commands take their folders from the machine's settings; they refuse while a session holds the folder; a removal that stopped halfway is
finished; one parser of descriptors). What was run again, and what it showed:

- **The environment cannot move the elevated commands.** In an elevated prompt with `ProgramData`, `PUBLIC`, `SystemDrive` and
  `ALLUSERSPROFILE` all pointed elsewhere, `windows-allow-home-folders` still wrote the record under the real `C:\ProgramData\Neore` and
  the entry on the real `C:\Users`, nothing was made under the override, and the removal restored the folder. **The system's own
  known-folder call (`SHGetKnownFolderPath`) was tried first and failed this way**: it expands `%SystemDrive%` from the process's
  environment (with the variable changed, "the folder that holds the home folders is not known"). The folders are now read unexpanded
  from `HKLM\...\ProfileList` and expanded with the drive of the kernel's Windows folder.
- **A second defect only the guest could show:** the first build of the check that `ProgramData` does not let users replace what is in it
  refused the real `ProgramData`, because its entry for users, `(A;CI;DCLCRPCR;;;BU)`, is written with the directory service's names for
  the file rights, which the parser did not know and counted as "could replace". The parser reads those names now, and the real descriptor
  of both guests is a test case.
- **Neither command runs while a session holds the folder.** With an entry for a profile SID (`S-1-15-2-...`, exactly `0x1000A0`, as a
  live session's own entry is) on `C:\Users`: the grant said `an agent session on this computer holds its own entry on this folder`, exit 1,
  descriptor unchanged, no record made; with the machine entry in place and such an entry added, the removal said the same, left the
  descriptor and kept the record; once the profile's entry was gone, the removal went through and `C:\Users` was identical to before
  everything, as text.
- **The removal killed at 21 moments (0 to 400 ms):** the removal had finished before each kill (a start takes about as long as the whole
  removal), so the window between its two writes was **not hit** on the guest; every next removal left `C:\Users` identical to the
  baseline. The halfway case is the unit test with a store that fails or stops after the first write.
- **An entry made while the agent runs is seen at its next command** (`an_entry_made_while_the_agent_runs_is_seen_at_the_next_command`,
  started as the standard user with a second window): the first command was refused; the administrator ran the grant; the second
  command, in the same agent and session, ran in Tier B and printed its output; the entry was taken out; the next command was refused
  again. No restart.
- **The forged exit** (a confined command that deletes the start file, appends a line to a file and exits `20052`, run with "Require
  sandbox" off, as the standard user with the entry in place so that Tier B really runs): 8 attempts, the file had exactly one line
  every time, none of the outputs began `[This command ran WITHOUT a sandbox`; 3 read as the command's own exit and 5 as the shell's
  ("could not enter the working folder"), so both branches of the race were seen.
- **The notes:** with no entry the standard user got the start notice (the Tier B summary and the short sentence about the folder) and the
  add-folder note (`winconfine::root_note`, what the settings window shows under the folder); with the entry, neither.
- **Administrator, the default path** (`neoreadmin`, elevated, an autologon session): `winconfine::` unit tests 127 of 127; the whole `winconfine_windows` binary 23 of 23 in 40 s (the machine tests against the real `C:\Users` included, behind the new check of `ProgramData`, which passed; the forged exit 6 read as the command's own and 2 as the shell's, the file one line each time); `agent_windows_shell` 14 of 15, the same module-path failure the study found. `C:\Users`, as text and as an `icacls /save` file, was identical to the baseline at the end.
- **For a repeat:** a change of the crate's feature set changes the hashed name of every test executable, so a copy under the old name is
  stale and runs old code without saying so. The runs above copy the newest executables to fixed names first.
- **A cosmetic leftover of the runs themselves:** killing a test by hand (the 40 s limit of one script) left a crashed session's entry on
  `C:\Users\neoretest`, whose journal was in a data folder of that test process and so was never recovered; the entry was taken out with
  `icacls`, and the one difference left against the first snapshot is that folder's auto-inherited flag. Nothing of the product's.

### Third round: the hosted runners (2026-12-24, CI)

On `windows-latest` and `windows-11-arm` two of the machine tests failed with "the folder for the record is not one only an
administrator can write". The logs do not say which check refused; the likely cause is the owner: a hosted runner's administrator may
own what it creates as its own SID, and the record's folder was made with no owner named. It is now made with owner `BA` and an
OWNER RIGHTS entry that leaves the owner no more than reading the permissions (inherited), and a folder is judged by owner `BA` or the
system alone: an earlier version of this fix also trusted the running administrator's own SID, which a security review showed to be
wrong (a process of the same administrator that is not elevated could have made a folder owned by that SID before the command ran). The
refusal says which check failed and prints what it found, and
`the_program_data_folder_of_this_machine_is_one_the_commands_accept` prints this machine's `ProgramData` and record folder, so a
runner that still differs shows its text. Not run on a guest (the guest's host asked for a check only the owner can complete);
type-checked and linted for Windows locally.

**What only CI or hardware proves:** the hosted runners are administrators, so the standard-user tests (`standard_user.rs`) skip
there and say so; the machine tests (`machine.rs`) run for real on both runners and on a Windows Server 2025 whose `C:\Users`
is not the one measured here; Windows 10 and Windows 11 on ARM with a standard user were not run for D and C (the study's ARM
caveat stands); the release `neore-host.exe` (not the debug one) was not started on a guest; a real UAC prompt (a non-elevated
administrator, who probably fails like a standard user) and a group-policy-managed machine were not tried.

## The NUL step (measured on the two guests, 2026-12-25)

**What was built:** `neore-host windows-allow-nul` (the entry and its record; `--persist` adds a copy of the host and a boot task), `windows-deny-nul`, `windows-nul-status` (rules and reasons: [windows-confinement.md](windows-confinement.md), "E: the NUL entry").
**Machines:** Windows 11 Pro 26200 and Windows 10 Pro 19045, both x64; an elevated administrator (`neoreadmin`, over ssh) for the commands and the standard
user `neoretest` for every confined run; Tier B only (no process container on either). Git for Windows 2.56.1 on both (installer checked against its
recorded SHA-256). The confined run is the agent's own PowerShell path (`shell::run_with`, Tier B) in `C:\neoretest-work`, a folder the standard user owns;
**setup for the folder, not part of the step:** `ALL APPLICATION PACKAGES` has `(S,RA,X)` on `C:\` (a standard user cannot open the drive's root for
the container, `C:\: 5`, without it).
**Which build:** the first round (both guests, the table below) ran the step as it was first written, where the task was always made; what is now `--persist`. The
round after the review ran the final code on a fresh copy of the Windows 11 guest, with the release build of `neore-host.exe`, by hand and with the suite (below).

**The descriptor of `\Device\Null`, read whole (owner, group, list, label), identical on both guests, before, and after the removal:**
`O:BAG:SYD:(A;;0x1201bf;;;WD)(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;RC)S:AI(ML;;NW;;;LW)`.
**With the entry (and after the reboot with the task):** the same text with `(A;;0x1201bf;;;AC)` after the last entry, and nothing else changed.

| In Tier B, standard user, `C:\neoretest-work`                    | Windows 11 26200 before                 | after allow                       | after reboot (task ran) | after deny             | Windows 10 19045 before | after allow                       | after reboot (task ran) | after deny             |
| ---------------------------------------------------------------- | --------------------------------------- | --------------------------------- | ----------------------- | ---------------------- | ----------------------- | --------------------------------- | ----------------------- | ---------------------- |
| `cmd /c "echo hi > nul"`                                         | `Access is denied.`, 1                  | 0                                 | 0                       | `Access is denied.`, 1 | `Access is denied.`, 1  | 0                                 | 0                       | `Access is denied.`, 1 |
| `git --version`, `init`, `add`, `commit -c ...`, `status`, `log` | 128 each (`could not open '/dev/null'`) | 0 each, the commit is listed      | 0 each                  | 128 each               | 128 each                | 0 each, the commit is listed      | 0 each                  | 128 each               |
| `sh.exe -c 'echo hi'` (git's Unix runtime)                       | not run                                 | exit `0xC0000142`, does not start | same                    | not run                | not run                 | exit `0xC0000142`, does not start | same                    | not run                |

**What makes it last.** With the task disabled, a restart gave back the default descriptor on both guests (the entry is gone, `windows-nul-status`
says `absent`, the record is still `present and valid`); with the task enabled, a restart left the entry in place and the task's last result was `0`. Running the
task by hand (`schtasks /Run`) added the entry to the default descriptor, last result `0`. **Without `--persist`** (final code, Windows 11, release build): allow
printed that the entry lasts until the next restart; a restart gave back the default descriptor with the record still there; `windows-allow-nul --reapply`, what a startup
script would run, put the entry back from the record (descriptor as with the entry, `status` `present`); no task and no copy of the program were made at any point.

**Idempotence and undo.** A second `windows-allow-nul` printed `... Nothing was changed.` and the descriptor was unchanged. `windows-deny-nul` printed
`Deleted the task ... Put the NUL device's permissions back exactly as they were ... Removed the copy of the program` (with `--persist`) or only the second sentence (without),
and the whole descriptor read back as the text above; a second `deny` printed `no record ... and none is there`, and `windows-allow-nul --reapply` with no record exited 1 with
`there is no record of the NUL entry` and changed nothing. In the first round an allow whose task could not be read back as written (a mistaken check, since fixed: the system writes
`<BootTrigger />`) took the entry out again; the task it had made is now deleted too. A task of ours left with no record (the record was removed by hand) was deleted by `windows-deny-nul`,
which left the entry made by hand alone and said so (Windows 10).

**A standard user.** `windows-allow-nul` and `windows-deny-nul` exit 3 (`this needs an administrator ... Nothing was changed`). `windows-nul-status` reads the
entry (`present`) and, **with the task and the record there**, says `cannot be told without an administrator` for them: the task list's registry key and the
record's folder are not readable to a standard user (error 5). Without them it says `not registered` (the key does not exist). Measured with the entry in
place on Windows 10 (first round) and on Windows 11 (final code, `--persist` and not).

**Windows Defender (Windows 11 26200, antimalware client 4.18.26110.10, real-time protection on).** In the first round, with signatures 1.467.144.0, the release build of
`neore-host.exe` (unsigned) ran `windows-allow-nul` with the task once successfully (entry added, task made); Defender then reported **`Behavior:Win32/Persistence.A!ml`**
against the program, the task file (`System32\Tasks\Neore NUL access`) and its registry key, and from then on refused to run the file or to copy it (`Operation did not
complete successfully because the file contains a virus or potentially unwanted software`), the task's copy included (last result `0x800700E1`). A **debug** build of the same
code, in the same flow (task, copy, two reboots), was not flagged. On Windows 10 (signatures 1.467.166.0) the same detection later fired on the **test binary**
(`winconfine_windows`, the one that makes the task) at its first administrator run after a restart; the earlier runs of that day, whose signature version was not recorded, had none.
**It did not reproduce in the final round:** on a fresh copy of the Windows 11 guest (signatures 1.467.144.0), the release build ran `windows-allow-nul`, `--persist`, two restarts,
the task and `windows-deny-nul`, and the suite with and without the task test, with no detection. So it is not deterministic, and why it fired is not known (a hash, a size,
the heuristic's state). **A computer with Defender or another endpoint product may block `--persist` for an unsigned build, and a block can quarantine the host the person
ran it from**; that is why `--persist` is off by default, and why it needs a signed build and a run on a managed computer before it is offered to anyone.

**The tests.** Unit tests on every platform, with fakes for the device, the task and the copy (rollback of a failed `--persist`, the order of a removal, a task of another name, a
task left with no record, a copy left behind, a write that failed after changing the device, a text with a label and a valid record). The integration suite
(`winconfine_windows`, 31 tests, 7 of them in `nul_access.rs`) as the elevated administrator in the interactive session, from the final build: **Windows 11 31 of 31** with
`NEORE_EXPECT_TIER=appcontainer`, and **31 of 31 again with `NEORE_NUL_TASK_TEST=1`** (the command line with `--persist`, run for real). (Without `NEORE_EXPECT_TIER` one test,
`the_decision_is_reported_and_is_the_one_the_runner_should_have`, fails on Windows 11: it asserts the tier the runner is said to decide on, and has nothing to do with NUL.) The
first round, before the review (30 tests): Windows 10 30 of 30 also with the task test, Windows 11 29 of 29 for the 29 then; the Windows 10 suite was **not** re-run on the final
build. The same suite as the standard user on Windows 10 (first round): 23 of 29 pass, the 6 that fail (4 matrix tests and 2 recovery tests) fail on
`could not be opened up for the shell (first: \\?\C:\: 5)`, the folder-above limit this document records for a standard user; that run was not repeated against a build of `main`.
The git check (`with_the_entry_a_confined_git_makes_a_repository_and_a_commit`) is skipped unless `NEORE_NUL_GIT_WORK` names a folder, and **fails without the entry**, which is
the control above. On Windows 11 the exclusion of the test folders from scanning was in place for the suite runs (the task test needs it where Defender flags the task).

**What CI runs, and why not more.** The elevated test on the real device (`the_entry_on_the_real_device_...`: `nul_access::allow`, a confined `cmd /c "echo hi > nul"` asserted to
fail before and to work after, what the tool's text would say, the re-apply, `nul_access::deny`, the list read back as it was) and the command line without `--persist` have the
precedent of `machine.rs`, which already changes `C:\Users` on a hosted runner (disposable, an administrator, a cleanup that takes the entry out if an assertion fails). The task and the
copy of the program are **not** made on a runner (`NEORE_NUL_TASK_TEST=1` only): see the Defender finding. Hosted-runner behaviour of either leg was not run when this was written
(not measured: the Server 2025 and Windows 11 ARM images' own descriptor of `NUL`, and whether their Tier B opens it).

## Git inside the confinement (measured on the two guests, recorded 2026-12-25)

**Machines and build.** Windows 11 Pro 26200 and Windows 10 Pro 19045, both x64, a standard user, Tier B (the AppContainer); Tier A is not
available on either (`processmodel.dll did not load: 126`). The build of `main` at `522ca3d`, running `shell::run_with` as the agent's
`powershell` tool does, with git for Windows 2.56.1 installed inside each guest.

**Result: every `git` call fails inside the confinement.** 315 calls per guest, all ended the same way, in every variant of the environment:

| Environment of the call                                   | Windows 11 (26200) | Windows 10 (19045) |
| --------------------------------------------------------- | ------------------ | ------------------ |
| as shipped (global file, `XDG_CONFIG_HOME`, no-system)    | exit 128           | exit 128           |
| without `GIT_CONFIG_NOSYSTEM` (what this change ships)    | exit 128           | exit 128           |
| without the global variables                              | exit 128           | exit 128           |
| bare (no git variables at all)                            | exit 128           | exit 128           |

Every one prints `fatal: could not open '/dev/null' for reading and writing: Permission denied`.

**Cause as measured.** Inside the AppContainer the `NUL` device cannot be opened (`cmd /c "echo hi > nul"` prints `Access is denied.`), and git
opens `/dev/null` at startup. Programs of git's own MSYS runtime (`sh.exe`, `uname.exe`) fail earlier, with
`NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-...): 0xC0000022` (access denied), so git's filters, hooks, ssh and gpg would break too.
**It is not diagnosed why `NUL` is denied**; nothing here says which part of the container, the grant or the launcher is the reason.

**Unconfined control** (the same guest, no sandbox): git works. With the variables as shipped before this change the system config is ignored;
with the variables of this change the system file applies (`core.autocrlf`, lfs, the credential helper). A commit with no identity exits 128
either way, and `git -c user.name=... -c user.email=... commit` works. The person's profile `.gitconfig` is refused to the confined shell with
`Access is denied`.

**What follows.** This affects every Windows run of the agent's shell today; it is not caused by the git variables and is not changed by them. The
agent's `powershell` description says that git does not run in the sandbox (and nothing about an identity or a global configuration). A
repository can be read and edited with the file tools but not committed from the shell, unless the person allows commands outside the sandbox or has made the opt-in NUL entry (the section above: with it, git ran in the same confinement).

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
