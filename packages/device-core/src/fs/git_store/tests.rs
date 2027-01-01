use super::*;
use serde_json::json;
use std::fs;
use std::sync::atomic::{AtomicU32, Ordering};

const OLD: &str = "1111111111111111111111111111111111111111";
const NEW: &str = "2222222222222222222222222222222222222222";
const PACK: &str = "pack-3333333333333333333333333333333333333333";

struct World {
    base: PathBuf,
}

impl World {
    /// A `.git` as a clone has it, and an object folder with one pack, git's own leftovers beside it.
    fn new() -> World {
        static COUNT: AtomicU32 = AtomicU32::new(0);

        let base = std::env::temp_dir().join(format!(
            "git-store-{}-{}",
            std::process::id(),
            COUNT.fetch_add(1, Ordering::SeqCst)
        ));

        for folder in [
            "git/objects/pack",
            "git/refs/remotes/origin",
            "own/pack",
            "outside",
        ] {
            fs::create_dir_all(base.join(folder)).unwrap();
        }

        for name in ["idx", "pack", "rev"] {
            fs::write(base.join("own/pack").join(format!("{PACK}.{name}")), name).unwrap();
        }

        fs::write(base.join("own/pack/tmp_pack_x"), "half").unwrap();

        World {
            base: fs::canonicalize(base).unwrap(),
        }
    }

    fn git(&self, name: &str) -> PathBuf {
        self.base.join("git").join(name)
    }

    fn receive(&self, branch: &str, before: Option<&str>) -> Result<bool, String> {
        receive(
            &json!({
                "gitFolder": self.base.join("git"),
                "objects": self.base.join("own"),
                "reference": { "before": before, "branch": branch, "log": "the line", "tip": NEW }
            })
            .to_string(),
        )
    }

    #[cfg(unix)]
    fn outside(&self) -> Vec<PathBuf> {
        fs::read_dir(self.base.join("outside"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect()
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

#[test]
fn places_the_pack_the_ref_and_its_log() {
    let world = World::new();

    assert_eq!(world.receive("x/main", None), Ok(true));
    assert_eq!(
        fs::read_to_string(world.git("refs/remotes/origin/x/main")).unwrap(),
        format!("{NEW}\n")
    );
    assert_eq!(
        fs::read_to_string(world.git("logs/refs/remotes/origin/x/main")).unwrap(),
        "the line\n"
    );

    let mut packs: Vec<String> = fs::read_dir(world.git("objects/pack"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();

    packs.sort();
    // Whole packs only, and no temporary file of ours.
    assert_eq!(
        packs,
        ["idx", "pack", "rev"].map(|name| format!("{PACK}.{name}"))
    );
    assert!(!world.git("refs/remotes/origin/x/main.lock").exists());
}

#[test]
fn moves_a_ref_only_from_where_it_was_said_to_be() {
    let world = World::new();
    let main = world.git("refs/remotes/origin/main");

    // Only in the packed list, as after git's own upkeep.
    fs::write(
        world.git("packed-refs"),
        format!("# pack-refs with: peeled\n{OLD} refs/remotes/origin/main\n"),
    )
    .unwrap();
    assert_eq!(world.receive("main", None), Ok(false));
    assert!(!main.exists());
    assert_eq!(world.receive("main", Some(OLD)), Ok(true));
    // The file counts, not the list.
    assert_eq!(world.receive("main", Some(OLD)), Ok(false));

    // Another git holds the lock, and keeps it.
    fs::write(world.git("refs/remotes/origin/main.lock"), "").unwrap();
    assert_eq!(world.receive("main", Some(NEW)), Ok(false));
    assert!(world.git("refs/remotes/origin/main.lock").exists());

    // A name that is a folder of another ref.
    assert!(world.receive("main/below", None).is_err());
}

#[test]
fn a_name_in_the_packed_list_need_not_be_text() {
    let world = World::new();
    let mut listing = format!("{OLD} refs/tags/caf").into_bytes();

    listing.extend_from_slice(b"\xe9\n");
    listing.extend_from_slice(format!("{OLD} refs/remotes/origin/main\n").as_bytes());
    fs::write(world.git("packed-refs"), listing).unwrap();
    assert_eq!(world.receive("main", Some(OLD)), Ok(true));
}

#[test]
fn an_empty_folder_in_the_place_of_the_ref_goes_and_a_full_one_stays() {
    let world = World::new();

    for top in ["refs", "logs/refs"] {
        fs::create_dir_all(world.git(top).join("remotes/origin/develop")).unwrap();
    }

    assert_eq!(world.receive("develop", None), Ok(true));
    assert!(world.git("refs/remotes/origin/develop").is_file());
    assert!(world.git("logs/refs/remotes/origin/develop").is_file());

    assert_eq!(world.receive("feature/x", None), Ok(true));
    assert!(world.receive("feature", None).is_err());
    assert!(world.git("refs/remotes/origin/feature/x").is_file());
}

#[test]
fn takes_no_name_that_leads_elsewhere() {
    let world = World::new();

    for branch in [
        "../x",
        "a/../../x",
        "",
        "a//b",
        "/a",
        "a\\b",
        "a:b",
        "a.lock",
    ] {
        assert!(world.receive(branch, None).is_err(), "{branch}");
    }
}

#[cfg(unix)]
fn link(world: &World, name: &str) {
    let place = world.git(name);

    let _ = fs::remove_dir_all(&place);
    fs::create_dir_all(place.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(world.base.join("outside"), place).unwrap();
}

#[cfg(unix)]
#[test]
fn writes_nothing_through_a_link_at_any_part() {
    for name in [
        "objects",
        "objects/pack",
        "refs",
        "refs/remotes",
        "refs/remotes/origin",
        "refs/remotes/origin/x",
        "logs",
        "logs/refs/remotes/origin/x",
    ] {
        let world = World::new();

        link(&world, name);
        assert!(world.receive("x/config", None).is_err(), "{name}");
        assert_eq!(world.outside(), Vec::<PathBuf>::new(), "{name}");
        assert!(
            !world.git("refs/remotes/origin/x/config").exists(),
            "{name}"
        );
    }
}

#[cfg(unix)]
#[test]
fn a_log_that_is_another_file_is_left_alone() {
    let world = World::new();
    let theirs = world.base.join("outside/profile");

    fs::write(&theirs, "theirs\n").unwrap();
    fs::create_dir_all(world.git("logs/refs/remotes/origin")).unwrap();
    fs::hard_link(&theirs, world.git("logs/refs/remotes/origin/main")).unwrap();
    assert!(world.receive("main", None).is_err());
    assert_eq!(fs::read_to_string(&theirs).unwrap(), "theirs\n");
}

/// An agent that may write `refs` swaps the folder for a link, over and over, while refs are written.
#[cfg(unix)]
#[test]
fn a_link_put_there_meanwhile_is_not_written_through() {
    use std::sync::atomic::AtomicBool;

    let world = World::new();
    let place = world.git("refs/remotes/origin/x");
    let aside = world.git("aside");
    let over = AtomicBool::new(false);

    fs::create_dir(&place).unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            while !over.load(Ordering::SeqCst) {
                let _ = fs::rename(&place, &aside);
                let _ = std::os::unix::fs::symlink(world.base.join("outside"), &place);
                let _ = fs::remove_file(&place);
                let _ = fs::rename(&aside, &place);
            }
        });

        for turn in 0..500 {
            let _ = world.receive(&format!("x/config-{turn}"), None);
        }

        over.store(true, Ordering::SeqCst);
    });

    assert_eq!(world.outside(), Vec::<PathBuf>::new());
}
