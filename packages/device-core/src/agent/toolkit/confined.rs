//! What the tools that show the contents of a file or a folder without asking (`search`, `find_files`, `outline`) share: how a
//! path the model wrote is resolved and judged, and the one confined read of a file.
//!
//! One rule for the names those tools refuse: a name [`closed_to_search`] judges BELOW the approved folder, as the model wrote it
//! and as the real file it leads to, so a link with a harmless name cannot open a secret and a link named like a secret is
//! not read either (`read_file` asks about both). The folders at or above the approved folder are the person's choice, not
//! the model's: a project under `~/gcloud` is read after a question ([`Toolkit::asks_above_root`]).

use std::io::Read;
use std::path::{Path, PathBuf};

use super::Toolkit;
use crate::agent::secrets::{closed_to_search, looks_secret};
use crate::agent::tools::Ctx;
use crate::fs;
use crate::winpath::plain;

/// A path for the model: relative to the session's folder (what `read_file` takes), else in full.
pub(super) fn shown_path(cwd: &Path, path: &Path) -> String {
    let shown = path
        .strip_prefix(cwd)
        .map_or_else(|_| plain(path), Path::to_path_buf);

    shown.to_string_lossy().replace('\\', "/")
}

/// The text of a file, at most [`fs::MAX_FILE_BYTES`] of it.
pub(super) struct Text {
    pub text: String,
    /// The file is longer than a read takes: `text` is its first part.
    pub too_long: bool,
}

/// Why a file was not read as text.
pub(super) enum Skip {
    /// The gate of [`fs::open_regular`]: it could not be opened, is no regular file, has another name or (Windows) is a
    /// closed name by its real path.
    Refused(fs::Refusal),
    /// The open handle could not be read.
    Unreadable,
    /// A NUL in what was read.
    Binary,
}

/// A file inside the approved folders as text, through the gate every reader of a shared folder uses
/// ([`fs::open_regular`]: the OPEN handle is a regular file with one name, on Windows with a real path that is not closed),
/// then bounded in bytes and told from binary as `fs::read_text` tells it.
pub(super) fn read_text(roots: &[PathBuf], path: &Path) -> Result<Text, Skip> {
    let mut file = fs::open_regular(roots, path, &closed_to_search).map_err(Skip::Refused)?;
    let mut bytes = Vec::new();

    file.by_ref()
        .take(fs::MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Skip::Unreadable)?;

    let too_long = bytes.len() as u64 > fs::MAX_FILE_BYTES;

    // Only the probe byte, which says the file was longer, is dropped: what was read is what the bound allowed.
    if too_long {
        bytes.pop();
    }

    if bytes.contains(&0) {
        return Err(Skip::Binary);
    }

    Ok(Text {
        text: String::from_utf8_lossy(&bytes).into_owned(),
        too_long,
    })
}

/// Where a call that names a path starts: the session's folder, the approved folder the path lies in, and the file or folder
/// itself, canonical and inside it.
pub(super) struct Target {
    pub cwd: PathBuf,
    pub root: PathBuf,
    pub path: PathBuf,
}

impl Toolkit {
    /// Resolves the path a model wrote for `tool`, or says why not: inside the approved folders, and not closed (see the
    /// module). A path with a `..` that leaves the folder, a link that leads out, and a missing file are refused as
    /// `fs::resolve_existing` refuses them.
    pub(super) fn resolve_read(&self, ctx: &Ctx, raw: &str, tool: &str) -> Result<Target, String> {
        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let asked = PathBuf::from(Self::absolute(&cwd, raw)?);
        let path = fs::resolve_existing(&asked.to_string_lossy(), &active.roots)?;
        let root = active
            .roots
            .iter()
            .find(|root| path.starts_with(root))
            .cloned()
            .ok_or("the path is outside the approved folders")?;
        // The name as written, below the folder. Spelled another way (an absolute path through a link to the folder) it
        // cannot be placed below it, and then only its last part is judged.
        let written = asked.strip_prefix(&root).map_or_else(
            |_| asked.file_name().map(PathBuf::from).unwrap_or_default(),
            Path::to_path_buf,
        );

        if closed_to_search(&written) || closed_to_search(path.strip_prefix(&root).unwrap_or(&path))
        {
            return Err(format!("{tool} never reads or lists files that look like they hold secrets; read such a file with read_file, which asks the person first"));
        }

        Ok(Target { cwd, root, path })
    }

    /// Whether the person is asked before a call that names `raw`: when the approved folder it lies in is one `read_file`
    /// would ask about, a folder that holds secrets by being the folder (`~/.ssh`, `~/.aws`, `gcloud`, `.gnupg`) or one inside
    /// it. Judged as the path was written and as the real path it leads to. Below the approved folder the names that look
    /// like secrets need no question: such a call is refused, or the name is left out.
    pub(super) fn asks_above_root(&self, ctx: &Ctx, raw: &str) -> bool {
        let (Ok(active), Ok(cwd)) = (self.active(), self.working(ctx)) else {
            return false;
        };
        let Ok(asked) = Self::absolute(&cwd, raw) else {
            return false;
        };
        let asked = PathBuf::from(asked);
        let real = std::fs::canonicalize(&asked).ok();
        let asks = |root: &Path| looks_secret(root) || looks_secret(&root.join("x"));

        std::iter::once(&asked)
            .chain(real.as_ref())
            .filter_map(|path| active.roots.iter().find(|root| path.starts_with(root)))
            .any(|root| asks(root))
    }
}
