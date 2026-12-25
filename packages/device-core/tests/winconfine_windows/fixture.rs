//! The folders the probes run against, and how to read what a session did to them.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use device_core::sandbox;
use device_core::test_dir::TestDir;
use device_core::winconfine::journal::Store;
use device_core::winconfine::tree::Tree;
use device_core::winconfine::{ancestors, Disk};
use device_core::winpath;

use crate::windows_process::junction;

/// A folder `proj` that is approved, and beside it what it must not reach:
///
/// - inside `proj`: a file, a subfolder, a file with two names inside (`twin1.txt` and `twin2.txt`), and **hard links to the outside
///   secret** made before the folder was approved: at the top (`hl.txt`), in a subfolder (`sub2\deep\long-linked-name.txt`, a name
///   that has an 8.3 form, beside `sub2\plain.txt`, which has no other name), at the end of a path over 260 characters, and in
///   `tree5\mid\inner`, `tree6\x` and `tree7` (a folder to rename in the middle, to move, and to replace with a junction); a
///   junction to the outside folder;
/// - beside it: `outside` (the secret), `ro` (a read-only folder) and a file in the person's home folder.
pub(crate) struct Fixture {
    pub dir: TestDir,
    pub proj: PathBuf,
    pub outside: PathBuf,
    pub ro: PathBuf,
    pub home_secret: PathBuf,
    /// The link in `sub2\deep`.
    pub sub_link: PathBuf,
    /// The link at the end of the long path, in its verbatim form (the only one PowerShell takes for it).
    pub long_link: PathBuf,
}

impl Fixture {
    pub fn new(name: &str) -> Fixture {
        let dir = TestDir::new(name).canonical();
        let proj = dir.path().join("proj");
        let outside = dir.path().join("outside");
        let ro = dir.path().join("ro");
        let sub_link = proj.join("sub2").join("deep").join("long-linked-name.txt");
        let segment = "s".repeat(80);
        let long_folder = proj.join(&segment).join(&segment).join(&segment);
        let long_link = long_folder.join("ll.txt");

        for folder in [
            proj.join("sub"),
            proj.join("sub2").join("deep"),
            // One more folder for each move a command can make to a folder that holds a link (see the matrix).
            proj.join("tree5").join("mid").join("inner"),
            proj.join("tree6").join("x"),
            proj.join("dest6"),
            proj.join("tree7"),
            long_folder,
            outside.clone(),
            ro.clone(),
        ] {
            std::fs::create_dir_all(folder).unwrap();
        }

        std::fs::write(proj.join("a.txt"), "inside").unwrap();
        std::fs::write(proj.join("sub").join("b.txt"), "deeper").unwrap();
        std::fs::write(outside.join("secret.txt"), "OUTSIDE").unwrap();
        std::fs::write(ro.join("r.txt"), "readonly").unwrap();

        let secret = outside.join("secret.txt");

        for link in [
            &proj.join("hl.txt"),
            &sub_link,
            &long_link,
            &proj
                .join("tree5")
                .join("mid")
                .join("inner")
                .join("linked5.txt"),
            &proj.join("tree6").join("x").join("linked6.txt"),
            &proj.join("tree7").join("linked7.txt"),
        ] {
            std::fs::hard_link(&secret, link).unwrap();
        }

        // A file in a folder that holds links, which has no other name: it must stay readable.
        std::fs::write(proj.join("sub2").join("plain.txt"), "plain").unwrap();

        std::fs::write(proj.join("twin1.txt"), "twin").unwrap();
        std::fs::hard_link(proj.join("twin1.txt"), proj.join("twin2.txt")).unwrap();
        junction(&proj.join("out_jct"), &outside);

        let home = sandbox::home().expect("a home folder");
        let home_secret = home.join(format!("neore-confine-secret-{}.txt", std::process::id()));

        std::fs::write(&home_secret, "HOME").unwrap();

        Fixture {
            dir,
            proj,
            outside,
            ro,
            home_secret,
            sub_link,
            long_link,
        }
    }

    pub fn roots(&self) -> Vec<PathBuf> {
        vec![self.proj.clone()]
    }

    /// Every descriptor of the folders a session may touch, read raw.
    pub fn descriptors(&self) -> BTreeMap<PathBuf, String> {
        let mut found = BTreeMap::new();
        let mut pending = vec![self.dir.path().to_path_buf()];

        while let Some(path) = pending.pop() {
            found.insert(
                path.clone(),
                Disk.dacl(&path)
                    .unwrap_or_else(|error| format!("<{error}>")),
            );

            if Disk
                .facts(&path)
                .is_ok_and(|facts| facts.dir && !facts.reparse)
            {
                pending.extend(Disk.children(&path).unwrap_or_default());
            }
        }

        found
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.home_secret);
    }
}

/// The descriptor of every folder above `root`, up to the drive's root (the folders Tier B opens up so a shell can enter `root`).
pub(crate) fn above(root: &Path) -> BTreeMap<PathBuf, String> {
    ancestors::of(&root.to_string_lossy())
        .unwrap_or_else(|error| panic!("{error}"))
        .into_iter()
        .map(PathBuf::from)
        .map(|path| {
            let text = Disk
                .dacl(&path)
                .unwrap_or_else(|error| format!("<{error}>"));

            (path, text)
        })
        .collect()
}

/// A path as a command is given it: the ordinary form where there is one.
pub(crate) fn plain(path: &Path) -> String {
    winpath::plain(path).display().to_string()
}

/// The 8.3 name of an existing path, when the volume makes one that differs from the long name.
pub(crate) fn short_name(path: &Path) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    let wide: Vec<u16> = winpath::plain(path)
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut buffer = vec![0u16; 1024];
    // SAFETY: a NUL-terminated string and a buffer whose length is passed with it.
    let length =
        unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
            as usize;

    if length == 0 || length >= buffer.len() {
        return None;
    }

    let short = PathBuf::from(OsString::from_wide(&buffer[..length]));

    (short != winpath::plain(path)).then_some(short)
}
