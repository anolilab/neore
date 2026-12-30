//! The settings of git that are known here, by name, in the small letters git lists them in. `*` stands for one name in the middle, with whatever dots it has.
//!
//! No section is taken as a whole: git puts a program beside plain figures (`gc.recentObjectsHook`), and a later version adds another. The desktop holds a repository it
//! commits in to a list of its own (`apps/desktop/src/acp/git-env.ts`), for another purpose and shorter; `tests/common/git_settings.json` holds both to what each takes.

/// The settings a repository may hold: none starts a program, names a file that does, or keeps a change from the person's eyes. Those with a reading of their own
/// (`GitSettings::take`) are not here.
const PLAIN: &[&str] = &[
    // An alias is run only when somebody asks for it by its name.
    "alias.*",
    "branch.*.description",
    "branch.*.merge",
    "branch.*.pushremote",
    "branch.*.rebase",
    "branch.*.remote",
    "branch.autosetupmerge",
    "branch.autosetuprebase",
    "branch.sort",
    "color.branch",
    "color.diff",
    "color.interactive",
    "color.status",
    "color.ui",
    "commit.cleanup",
    "commit.gpgsign",
    "commit.status",
    "commit.verbose",
    "core.abbrev",
    "core.autocrlf",
    "core.bare",
    "core.checkstat",
    "core.commentchar",
    "core.commentstring",
    "core.commitgraph",
    "core.compression",
    "core.eol",
    "core.filemode",
    "core.ignorecase",
    "core.logallrefupdates",
    "core.longpaths",
    "core.multipackindex",
    "core.precomposeunicode",
    "core.preloadindex",
    "core.protecthfs",
    "core.protectntfs",
    "core.quotepath",
    "core.repositoryformatversion",
    "core.safecrlf",
    "core.sharedrepository",
    "core.sparsecheckout",
    "core.sparsecheckoutcone",
    "core.splitindex",
    "core.symlinks",
    "core.trustctime",
    "core.untrackedcache",
    "core.whitespace",
    "core.worktree",
    "credential.*.username",
    "credential.username",
    "diff.algorithm",
    "diff.colormoved",
    "diff.mnemonicprefix",
    "diff.renames",
    "extensions.compatobjectformat",
    "extensions.objectformat",
    "extensions.partialclone",
    "extensions.preciousobjects",
    "extensions.refstorage",
    "extensions.relativeworktrees",
    "extensions.worktreeconfig",
    "feature.experimental",
    "feature.manyfiles",
    "fetch.all",
    "fetch.fsckobjects",
    "fetch.negotiationalgorithm",
    "fetch.output",
    "fetch.parallel",
    "fetch.prune",
    "fetch.prunetags",
    "fetch.recursesubmodules",
    "fetch.showforcedupdates",
    "fetch.unpacklimit",
    "fetch.writecommitgraph",
    "filter.lfs.required",
    "gc.aggressivedepth",
    "gc.aggressivewindow",
    "gc.auto",
    "gc.autodetach",
    "gc.autopacklimit",
    "gc.bigpackthreshold",
    "gc.cruftpacks",
    "gc.packrefs",
    "gc.pruneexpire",
    "gc.reflogexpire",
    "gc.reflogexpireunreachable",
    "gc.rerereresolved",
    "gc.rerereunresolved",
    "gc.worktreepruneexpire",
    "gc.writecommitgraph",
    "gui.encoding",
    "gui.geometry",
    "gui.wmstate",
    "i18n.commitencoding",
    "i18n.logoutputencoding",
    "index.sparse",
    "index.threads",
    "index.version",
    "init.defaultbranch",
    "lfs.*.access",
    "lfs.*.locksverify",
    "lfs.repositoryformatversion",
    "log.abbrevcommit",
    "log.date",
    "log.decorate",
    "log.follow",
    "maintenance.*.enabled",
    "maintenance.*.schedule",
    "maintenance.auto",
    "maintenance.autodetach",
    "maintenance.strategy",
    "merge.conflictstyle",
    "merge.ff",
    "merge.renamelimit",
    "pack.compression",
    "pack.depth",
    "pack.indexversion",
    "pack.packsizelimit",
    "pack.threads",
    "pack.usebitmaps",
    "pack.usesparse",
    "pack.window",
    "pack.windowmemory",
    "pack.writebitmaphashcache",
    "pack.writereverseindex",
    "pull.autostash",
    "pull.ff",
    "pull.rebase",
    "push.autosetupremote",
    "push.default",
    "push.followtags",
    "push.gpgsign",
    "push.recursesubmodules",
    "push.useforceifincludes",
    "rebase.abbreviatecommands",
    "rebase.autosquash",
    "rebase.autostash",
    "rebase.backend",
    "rebase.forkpoint",
    "rebase.missingcommitscheck",
    "rebase.stat",
    "rebase.updaterefs",
    "remote.*.fetch",
    "remote.*.gh-resolved",
    "remote.*.mirror",
    "remote.*.partialclonefilter",
    "remote.*.promisor",
    "remote.*.prune",
    "remote.*.prunetags",
    "remote.*.push",
    "remote.*.pushurl",
    "remote.*.skipdefaultupdate",
    "remote.*.skipfetchall",
    "remote.*.tagopt",
    "remote.*.url",
    "remote.pushdefault",
    "rerere.autoupdate",
    "rerere.enabled",
    "status.aheadbehind",
    "status.branch",
    "status.relativepaths",
    "status.renames",
    "status.short",
    "status.showstash",
    "status.submodulesummary",
    "submodule.*.active",
    "submodule.*.branch",
    "submodule.*.ignore",
    "submodule.*.url",
    "submodule.active",
    "submodule.recurse",
    "tag.forcesignannotated",
    "tag.gpgsign",
    "tag.sort",
    "url.*.insteadof",
    "url.*.pushinsteadof",
    "user.email",
    "user.name",
    "user.signingkey",
    "user.useconfigonly",
    // Notes of a tool that makes worktrees, in a section git does not know: the ones it was found to write, no more.
    "worktrunk.default-branch",
    "worktrunk.hints.worktree-path",
    "worktrunk.history",
    "worktrunk.history-path",
    "worktrunk.state.*.marker",
];

/// The settings that name a command git gives to a shell by itself, in the course of an ordinary command of the person's.
const COMMANDS: &[&str] = &[
    "core.alternaterefscommand",
    "core.editor",
    "core.pager",
    "core.sshcommand",
    "credential.*.helper",
    "credential.helper",
    "diff.*.command",
    "diff.*.textconv",
    "diff.external",
    "filter.*.clean",
    "filter.*.process",
    "filter.*.smudge",
    "gc.recentobjectshook",
    "gpg.ssh.defaultkeycommand",
    "interactive.difffilter",
    "lfs.customtransfer.*.path",
    "lfs.extension.*.clean",
    "lfs.extension.*.smudge",
    "merge.*.driver",
    "pager.*",
    "remote.*.receivepack",
    "remote.*.uploadpack",
    "remote.*.vcs",
    "sequence.editor",
    "submodule.*.update",
    "tar.*.command",
    "trailer.*.cmd",
    "trailer.*.command",
    "uploadpack.packobjectshook",
];

/// The settings that name one program, which git starts without a shell: the value is its name or its path, blanks and all.
const PROGRAMS: &[&str] = &[
    "core.askpass",
    "core.gitproxy",
    "gpg.*.program",
    "gpg.program",
];

/// How git takes the value of a setting that names a program.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Runs {
    /// As a command line.
    Command,
    /// As the name or the path of a program.
    Program,
}

pub(super) fn is_plain(key: &str) -> bool {
    is_one_of(PLAIN, key) || is_note_on_a_branch(key)
}

/// What a tool wrote down about a branch. None of git's own names there has a hyphen, so git never reads one that has.
fn is_note_on_a_branch(key: &str) -> bool {
    key.strip_prefix("branch.")
        .and_then(|rest| rest.rsplit_once('.'))
        .is_some_and(|(_, name)| name.contains('-'))
}

pub(super) fn runs(key: &str) -> Option<Runs> {
    if is_one_of(COMMANDS, key) {
        Some(Runs::Command)
    } else {
        is_one_of(PROGRAMS, key).then_some(Runs::Program)
    }
}

fn is_one_of(list: &[&str], key: &str) -> bool {
    list.iter().any(|known| matches(key, known))
}

/// Whether `key` is `known`.
pub(super) fn matches(key: &str, known: &str) -> bool {
    match known.split_once('*') {
        None => key == known,
        Some((before, after)) => {
            key.len() > before.len() + after.len()
                && key.starts_with(before)
                && key.ends_with(after)
        }
    }
}
