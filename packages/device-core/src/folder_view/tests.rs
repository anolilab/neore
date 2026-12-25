use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::os::unix::net::UnixListener;

use super::*;
use crate::test_dir::TestDir;

/// `<scratch>/root` is the folder that is viewed; `<scratch>/outside` holds what must never be reached.
fn scratch(name: &str) -> (TestDir, PathBuf, PathBuf) {
    let dir = TestDir::new(&format!("folder-view-{name}")).canonical();
    let root = dir.join("root");
    let outside = dir.join("outside");

    fs::create_dir_all(root.join("src")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(root.join("README.md"), "# hello\n").unwrap();
    fs::write(root.join("src/a.ts"), "export const a = 1;\n").unwrap();
    fs::write(outside.join("key.txt"), "outside secret\n").unwrap();

    (dir, root, outside)
}

fn refused(read: &FileRead, reason: Reason) {
    assert_eq!(read.kind, ViewKind::Refused, "{read:?}");
    assert_eq!(read.reason, Some(reason), "{read:?}");
    assert!(read.bytes.is_empty());
}

#[test]
fn a_plain_file_reads_as_text() {
    let (_dir, root, _) = scratch("plain");
    let read = read(&root, "src/a.ts");

    assert_eq!(read.kind, ViewKind::Text);
    assert_eq!(read.bytes, b"export const a = 1;\n");
    assert!(!read.truncated);
}

#[test]
fn a_path_that_is_not_a_plain_relative_path_is_refused_before_anything_is_opened() {
    let (_dir, root, outside) = scratch("paths");
    let long = "a/".repeat(600);

    for path in [
        "..",
        "../outside/key.txt",
        "src/../../outside/key.txt",
        "a/../../x",
        "/etc/passwd",
        &outside.join("key.txt").to_string_lossy(),
        "C:\\x",
        "C:/x",
        "\\\\?\\C:\\x",
        "\\\\host\\share\\x",
        "src\\a.ts",
        "a\0b",
        "a//b",
        "src/",
        "./src/a.ts",
        "src/./a.ts",
        "src/a.ts:stream",
        long.as_str(),
    ] {
        refused(&read(&root, path), Reason::Path);
    }

    // The top of the folder is a listing, not a file.
    refused(&read(&root, ""), Reason::Path);

    // 1,024 bytes is allowed as far as the rule goes (the file is not there).
    assert!(check_relative(&"a".repeat(1024)).is_ok());
    assert_eq!(check_relative(&"a".repeat(1025)), Err(Reason::Path));
}

#[test]
fn a_link_is_listed_as_a_link_and_never_followed() {
    let (_dir, root, outside) = scratch("links");

    symlink(outside.join("key.txt"), root.join("out-file")).unwrap();
    symlink(&outside, root.join("out-dir")).unwrap();
    symlink(root.join("README.md"), root.join("in-file")).unwrap();
    symlink("src", root.join("in-dir")).unwrap();

    let page = list(&root, "", None, 100).unwrap();
    let kind = |name: &str| page.entries.iter().find(|e| e.name == name).unwrap().kind;

    for name in ["out-file", "out-dir", "in-file", "in-dir"] {
        assert_eq!(kind(name), EntryKind::Link, "{name}");
    }

    // Not a link that leaves the folder, and not one that stays inside it.
    for path in ["out-file", "in-file", "out-dir/key.txt", "in-dir/a.ts"] {
        refused(&read(&root, path), Reason::Unreadable);
    }

    // Nor a folder listing through a link.
    assert!(list(&root, "out-dir", None, 100).is_err());
    assert!(list(&root, "in-dir", None, 100).is_err());
}

#[test]
fn a_hard_link_is_refused_to_a_file_inside_and_to_one_outside() {
    let (_dir, root, outside) = scratch("hard");

    fs::hard_link(root.join("README.md"), root.join("second-name.md")).unwrap();
    fs::hard_link(outside.join("key.txt"), root.join("looks-fine.txt")).unwrap();

    for path in ["README.md", "second-name.md", "looks-fine.txt"] {
        refused(&read(&root, path), Reason::HardLinked);
    }

    // Once the other name is gone the file is an ordinary one again.
    fs::remove_file(root.join("second-name.md")).unwrap();
    assert_eq!(read(&root, "README.md").kind, ViewKind::Text);
}

#[test]
fn a_pipe_a_socket_and_a_folder_are_refused_without_hanging() {
    let (_dir, root, _) = scratch("special");
    let pipe = std::ffi::CString::new(root.join("pipe").to_string_lossy().as_bytes()).unwrap();

    // SAFETY: `pipe` is a NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);

    let _socket = UnixListener::bind(root.join("sock")).unwrap();

    for path in ["pipe", "sock", "src"] {
        refused(&read(&root, path), Reason::Unreadable);
    }
}

#[test]
fn a_copy_holds_every_byte_past_the_views_cut_and_of_a_binary_file() {
    let (_dir, root, _) = scratch("whole");
    let long = vec![b'x'; TEXT_CAP as usize + 10];

    fs::write(root.join("long.txt"), &long).unwrap();
    fs::write(root.join("app.bin"), b"\0\x01\x02").unwrap();

    assert!(read(&root, "long.txt").truncated);

    let whole = read_whole(&root, "long.txt");

    assert_eq!(whole.kind, ViewKind::Whole);
    assert_eq!(whole.bytes, long);
    assert_eq!(whole.size, long.len() as u64);
    assert_eq!(read_whole(&root, "app.bin").bytes, b"\0\x01\x02");
}

#[test]
fn a_copy_is_judged_as_a_read_is() {
    let (_dir, root, outside) = scratch("whole-refused");

    fs::write(root.join(".env"), "TOKEN=1\n").unwrap();
    symlink(outside.join("key.txt"), root.join("out-file")).unwrap();
    fs::hard_link(outside.join("key.txt"), root.join("looks-fine.txt")).unwrap();

    // Sparse: the size is what counts, and nothing that large is written.
    fs::File::create(root.join("huge.iso"))
        .unwrap()
        .set_len(SAVE_CAP + 1)
        .unwrap();

    for (path, reason) in [
        ("../outside/key.txt", Reason::Path),
        (".env", Reason::Secret),
        ("out-file", Reason::Unreadable),
        ("looks-fine.txt", Reason::HardLinked),
        ("missing", Reason::NotFound),
        ("src", Reason::Unreadable),
        ("huge.iso", Reason::TooLarge),
    ] {
        refused(&read_whole(&root, path), reason);
    }
}

#[test]
fn text_is_cut_at_one_mib_and_says_so() {
    let (_dir, root, _) = scratch("big");

    fs::write(root.join("exact.txt"), vec![b'x'; TEXT_CAP as usize]).unwrap();
    fs::write(root.join("over.txt"), vec![b'x'; TEXT_CAP as usize + 1]).unwrap();

    let exact = read(&root, "exact.txt");
    let over = read(&root, "over.txt");

    assert_eq!(
        (exact.bytes.len() as u64, exact.truncated),
        (TEXT_CAP, false)
    );
    assert_eq!((over.bytes.len() as u64, over.truncated), (TEXT_CAP, true));
    assert_eq!(over.size, TEXT_CAP + 1);
}

#[test]
fn a_cut_inside_a_multi_byte_character_keeps_the_text_instead_of_turning_it_binary() {
    let (_dir, root, _) = scratch("utf8");
    // One ASCII byte first, so every two-byte character straddles an even boundary: the cap falls inside one.
    let mut text = String::from("a");

    text.push_str(&"é".repeat(TEXT_CAP as usize));
    fs::write(root.join("accents.txt"), &text).unwrap();

    let read = read(&root, "accents.txt");

    assert_eq!(read.kind, ViewKind::Text);
    assert!(read.truncated);
    assert!(read.bytes.len() as u64 <= TEXT_CAP);
    assert!(String::from_utf8(read.bytes).is_ok());
}

#[test]
fn invalid_utf8_and_a_nul_in_the_first_8_kib_are_binary() {
    let (_dir, root, _) = scratch("binary");
    let mut late_nul = vec![b'x'; 9000];

    late_nul.push(0);
    late_nul.extend_from_slice(b"tail");
    fs::write(root.join("bad.txt"), [b'a', 0xff, 0xfe, b'b']).unwrap();
    fs::write(root.join("nul.txt"), [b'a', 0, b'b']).unwrap();
    fs::write(root.join("late.txt"), &late_nul).unwrap();
    // The signature of a PNG under a text name is not an image, and is not text either.
    fs::write(
        root.join("fake.txt"),
        [
            &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][..],
            &[0; 32],
        ]
        .concat(),
    )
    .unwrap();

    for path in ["bad.txt", "nul.txt", "fake.txt"] {
        let read = read(&root, path);

        assert_eq!(read.kind, ViewKind::Binary, "{path}");
        assert!(read.bytes.is_empty());
    }

    // Only the first 8 KiB decide binary: a NUL after them is valid UTF-8 and is shown.
    assert_eq!(read(&root, "late.txt").kind, ViewKind::Text);
}

#[test]
fn an_image_and_a_pdf_are_known_by_their_bytes_and_their_name_together() {
    let (_dir, root, _) = scratch("media");
    let png = [
        &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][..],
        &[1; 64],
    ]
    .concat();
    let pdf = [&b"%PDF-1.7\n"[..], &[2; 64]].concat();

    fs::write(root.join("pic.png"), &png).unwrap();
    fs::write(root.join("PIC.PNG"), &png).unwrap();
    fs::write(root.join("doc.pdf"), &pdf).unwrap();
    // The name says image, the bytes say text.
    fs::write(root.join("liar.png"), "<html>hello</html>").unwrap();
    // An SVG runs in a browser: it is text, never an image.
    fs::write(root.join("logo.svg"), "<svg onload=\"x()\"></svg>").unwrap();

    let image = read(&root, "pic.png");

    assert_eq!(
        (image.kind, image.mime),
        (ViewKind::Image, Some("image/png"))
    );
    assert_eq!(image.bytes, png);
    assert_eq!(read(&root, "PIC.PNG").kind, ViewKind::Image);

    let document = read(&root, "doc.pdf");

    assert_eq!(
        (document.kind, document.mime),
        (ViewKind::Pdf, Some("application/pdf"))
    );
    assert_eq!(read(&root, "liar.png").kind, ViewKind::Text);
    assert_eq!(read(&root, "logo.svg").kind, ViewKind::Text);
}

#[test]
fn an_image_over_8_mib_and_a_pdf_over_20_mib_are_too_large() {
    let (_dir, root, _) = scratch("caps");
    let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let image = fs::File::create(root.join("big.png")).unwrap();
    let pdf = fs::File::create(root.join("big.pdf")).unwrap();
    let just_under = fs::File::create(root.join("fits.png")).unwrap();

    std::io::Write::write_all(&mut &image, &png).unwrap();
    image.set_len(IMAGE_CAP + 1).unwrap();
    std::io::Write::write_all(&mut &pdf, b"%PDF-1.7\n").unwrap();
    pdf.set_len(PDF_CAP + 1).unwrap();
    std::io::Write::write_all(&mut &just_under, &png).unwrap();
    just_under.set_len(IMAGE_CAP).unwrap();

    for path in ["big.png", "big.pdf"] {
        let read = read(&root, path);

        refused(&read, Reason::TooLarge);
        assert!(read.size > IMAGE_CAP);
    }

    assert_eq!(read(&root, "fits.png").kind, ViewKind::Image);
}

#[test]
fn credential_files_are_refused_by_name_and_never_opened() {
    let (_dir, root, _) = scratch("secrets");

    for name in [
        ".env",
        ".env.local",
        "server.pem",
        "id_rsa",
        "credentials.json",
        ".npmrc",
    ] {
        fs::write(root.join(name), "secret").unwrap();
        // Mode 000: an attempt to open it would fail as `Unreadable`, so `Secret` proves it was not tried.
        fs::set_permissions(root.join(name), fs::Permissions::from_mode(0o000)).unwrap();
        refused(&read(&root, name), Reason::Secret);
    }

    fs::write(root.join(".env.example"), "KEY=\n").unwrap();
    assert_eq!(read(&root, ".env.example").kind, ViewKind::Text);

    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join(".git/config"), "[core]\n").unwrap();
    refused(&read(&root, ".git/config"), Reason::Secret);
    assert_eq!(list(&root, ".git", None, 10).unwrap_err(), Reason::Secret);
}

#[test]
fn a_listing_names_every_entry_and_greys_the_credential_ones() {
    let (_dir, root, _) = scratch("list");

    fs::write(root.join(".env"), "x").unwrap();
    fs::write(root.join(".env.example"), "x").unwrap();
    fs::create_dir_all(root.join(".ssh")).unwrap();

    let page = list(&root, "", None, 100).unwrap();
    let names: Vec<&str> = page.entries.iter().map(|e| e.name.as_str()).collect();
    let entry = |name: &str| page.entries.iter().find(|e| e.name == name).unwrap();

    assert_eq!(names, [".env", ".env.example", ".ssh", "README.md", "src"]);
    assert_eq!(entry(".env").hidden, Some(Reason::Secret));
    assert_eq!(entry(".ssh").hidden, Some(Reason::Secret));
    assert_eq!(entry(".env.example").hidden, None);
    assert_eq!(
        (entry("src").kind, entry("README.md").kind),
        (EntryKind::Dir, EntryKind::File)
    );
    assert_eq!(entry("README.md").size, 8);
    assert!(page.next.is_none());
}

#[test]
fn a_listing_pages_by_name() {
    let (_dir, root, _) = scratch("pages");

    for number in 0..5 {
        fs::write(root.join(format!("f{number}")), "x").unwrap();
    }

    let first = list(&root, "", None, 3).unwrap();
    let second = list(&root, "", first.next.as_deref(), 3).unwrap();
    let names =
        |page: &ListPage| -> Vec<String> { page.entries.iter().map(|e| e.name.clone()).collect() };

    assert_eq!(names(&first), ["README.md", "f0", "f1"]);
    assert!(first.next.is_some());
    assert_eq!(names(&second), ["f2", "f3", "f4"]);
}

#[test]
fn a_file_cannot_be_listed_and_a_missing_path_is_not_found() {
    let (_dir, root, _) = scratch("missing");

    assert!(list(&root, "README.md", None, 10).is_err());
    refused(&read(&root, "nope.txt"), Reason::NotFound);
    refused(&read(&root.join("gone"), "a.txt"), Reason::NotFound);
}

#[test]
fn a_name_search_finds_a_subsequence_ignoring_case_and_stays_in_bounds() {
    let (_dir, root, outside) = scratch("search");

    fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    fs::create_dir_all(root.join("src/deep")).unwrap();
    fs::write(root.join("node_modules/pkg/Index.ts"), "x").unwrap();
    fs::write(root.join("src/deep/Index.TS"), "x").unwrap();
    fs::write(root.join(".env"), "x").unwrap();
    fs::write(outside.join("index.ts"), "x").unwrap();
    symlink(&outside, root.join("link-dir")).unwrap();
    symlink(outside.join("index.ts"), root.join("link-index.ts")).unwrap();

    let hits = search_names(&root, "idx", 50).unwrap();

    // Not the dependency folder, not the link, not what is outside.
    assert_eq!(hits.paths, ["src/deep/Index.TS"]);
    assert_eq!(
        search_names(&root, "env", 50).unwrap().paths,
        Vec::<String>::new()
    );
    assert_eq!(
        search_names(&root, "readme", 50).unwrap().paths,
        ["README.md"]
    );
    assert!(search_names(&root, "  ", 50).is_err());
    assert!(search_names(&root, &"a".repeat(129), 50).is_err());
}

#[test]
fn a_name_search_returns_at_most_the_limit() {
    let (_dir, root, _) = scratch("limit");

    for number in 0..60 {
        fs::write(root.join(format!("match-{number:02}.txt")), "x").unwrap();
    }

    let hits = search_names(&root, "match", 500).unwrap();

    assert_eq!(hits.paths.len(), MAX_SEARCH_HITS);
    assert!(hits.truncated);
    assert_eq!(search_names(&root, "match", 5).unwrap().paths.len(), 5);
}

#[test]
fn the_root_itself_may_be_reached_through_a_link_but_nothing_below_it() {
    let (dir, root, _) = scratch("root-link");
    let alias = dir.join("alias");

    symlink(&root, &alias).unwrap();

    // The root the person approved is canonicalised once; the walk below it follows nothing.
    assert_eq!(read(&alias, "README.md").kind, ViewKind::Text);
    refused(&read(&alias, "../outside/key.txt"), Reason::Path);
}

#[test]
fn a_short_name_of_the_windows_kind_is_recognised() {
    for name in ["GIT~1", "CREDEN~1.JSO", "a~2b"] {
        assert!(is_short_name(name), "{name}");
    }

    for name in ["~", "a~b", "~a", "notes~", "a~"] {
        assert!(!is_short_name(name), "{name}");
    }
}
