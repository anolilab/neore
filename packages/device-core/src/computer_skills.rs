//! The skills AI tools keep in the person's home folder (`<folder>/<name>/SKILL.md`), read for "Skills on my computers" in the
//! app's skill settings. Two tools, both started by a click there and never by a chat: `skills_list` says which skills exist (name,
//! description, size and a fingerprint of the text) and `skills_read` sends the `SKILL.md` of the ones the person ticked. The
//! request only ever PICKS a folder from [`FOLDERS`] by id and a skill by its folder's name; no path comes from it.
//!
//! Each file goes through the same checks as a global instruction file (`global_instructions.rs`): every link on the way must stay
//! inside the home folder and outside every shared folder, the file must be a regular Markdown file with no other name, and the run
//! reads only what the prompt showed. Nothing but `SKILL.md` is read: a skill's scripts and other files are counted, not sent.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::global_instructions::{
    fit, read_text, reopen, resolve_file, walk, without_text, Resolved, MARKDOWN, MAX_FILE_BYTES,
    OUTSIDE_HOME, SHARED,
};
use crate::hmac::to_hex;

/// A place AI tools keep a person's own skills in, under the home folder.
#[derive(Debug, PartialEq, Eq)]
pub struct SkillFolder {
    pub id: &'static str,
    pub relative: &'static str,
}

/// Every folder these tools may look into. Keep in step with `COMPUTER_SKILL_FOLDERS` in the backend.
pub const FOLDERS: &[SkillFolder] = &[
    SkillFolder {
        id: "agents",
        relative: ".agents/skills",
    },
    SkillFolder {
        id: "claude",
        relative: ".claude/skills",
    },
    SkillFolder {
        id: "codex",
        relative: ".codex/skills",
    },
    SkillFolder {
        id: "cursor",
        relative: ".cursor/skills",
    },
    SkillFolder {
        id: "gemini",
        relative: ".gemini/skills",
    },
];

pub const LIST_TOOL: &str = "skills_list";
pub const READ_TOOL: &str = "skills_read";
const SKILL_FILE: &str = "SKILL.md";
/// The most skills one list names, over all folders; the rest are counted.
const MAX_LISTED: usize = 200;
/// The most skills one read takes.
const MAX_PICKED: usize = 10;
const MAX_NAME: usize = 64;
const MAX_DESCRIPTION: usize = 300;

pub fn is_computer_skills_tool(tool: &str) -> bool {
    tool == LIST_TOOL || tool == READ_TOOL
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Skill {
    folder: &'static SkillFolder,
    name: String,
    resolved: Resolved,
}

impl Skill {
    fn relative(&self) -> String {
        format!("{}/{}/{SKILL_FILE}", self.folder.relative, self.name)
    }
}

/// A planned request: `reads` says whether the text is sent. `skills` is what the prompt shows and the run must find again.
#[derive(Clone, Debug)]
pub struct Request {
    home: PathBuf,
    pub reads: bool,
    roots: Vec<PathBuf>,
    skills: Vec<Skill>,
    /// Skills past [`MAX_LISTED`], and folders that could not be looked into.
    unlisted: usize,
    unread: Vec<(&'static SkillFolder, &'static str)>,
}

/// The same approval: the same skills at the same places. As in `global_instructions.rs`, the shared folders are checked again
/// when it runs and are not part of it.
impl PartialEq for Request {
    fn eq(&self, other: &Self) -> bool {
        self.home == other.home
            && self.reads == other.reads
            && self.skills == other.skills
            && self.unlisted == other.unlisted
            && self.unread == other.unread
    }
}

impl Eq for Request {}

/// Plans `tool` against `home` (the canonical home folder) and the shared `roots` (canonical).
pub fn plan(
    tool: &str,
    input: &Value,
    home: Option<PathBuf>,
    roots: &[PathBuf],
) -> Result<Request, String> {
    let home = home.ok_or("the home folder could not be found")?;
    let reads = tool == READ_TOOL;
    let mut request = Request {
        home,
        reads,
        roots: roots.to_vec(),
        skills: Vec::new(),
        unlisted: 0,
        unread: Vec::new(),
    };
    let picked = if reads {
        picked(input)?
    } else {
        request.find_all()
    };

    request.skills = picked
        .into_iter()
        .map(|(folder, name)| {
            let mut skill = Skill {
                folder,
                name,
                resolved: Resolved::Missing,
            };

            skill.resolved = resolve_file(&request.home, &skill.relative(), &MARKDOWN, roots);
            skill
        })
        .collect();

    Ok(request)
}

/// A skill's folder name as a request may give it: one plain name, no path and nothing hidden.
fn is_skill_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME
        && !name.starts_with('.')
        && name
            .chars()
            .all(|letter| letter.is_alphanumeric() || matches!(letter, '-' | '_' | '.' | ' '))
}

fn picked(input: &Value) -> Result<Vec<(&'static SkillFolder, String)>, String> {
    let picks = input
        .get("skills")
        .and_then(Value::as_array)
        .filter(|skills| !skills.is_empty() && skills.len() <= MAX_PICKED)
        .ok_or_else(|| format!("pick between one and {MAX_PICKED} skills"))?;
    let mut found = Vec::with_capacity(picks.len());

    for pick in picks {
        let text = |key: &str| pick.get(key).and_then(Value::as_str);
        let folder = text("folder")
            .and_then(|id| FOLDERS.iter().find(|folder| folder.id == id))
            .ok_or("only the listed skill folders can be read")?;
        let name = text("name")
            .filter(|name| is_skill_name(name))
            .ok_or("that is not the name of a skill")?;
        let pick = (folder, name.to_owned());

        if found.contains(&pick) {
            return Err("a skill was picked twice".into());
        }

        found.push(pick);
    }

    Ok(found)
}

impl Request {
    /// Every skill's name in every folder that is there, sorted within its folder.
    fn find_all(&mut self) -> Vec<(&'static SkillFolder, String)> {
        let mut found = Vec::new();

        for folder in FOLDERS {
            match self.names_in(folder) {
                Ok(names) => found.extend(names.into_iter().map(|name| (folder, name))),
                Err(reason) => self.unread.push((folder, reason)),
            }
        }

        self.unlisted = found.len().saturating_sub(MAX_LISTED);
        found.truncate(MAX_LISTED);
        found
    }

    /// The folder itself is held to the rules of its files: a link that leaves the home folder, or enters a shared one, is not
    /// followed.
    fn names_in(&self, folder: &SkillFolder) -> Result<Vec<String>, &'static str> {
        let shared = |place: &Path| self.roots.iter().any(|root| place.starts_with(root));
        let Some(real) = walk(&self.home, &self.home.join(folder.relative), shared)? else {
            return Ok(Vec::new());
        };

        if !real.starts_with(&self.home) {
            return Err(OUTSIDE_HOME);
        }

        if shared(&real) {
            return Err(SHARED);
        }

        let mut names: Vec<String> = fs::read_dir(&real)
            .map_err(|_| "it could not be read")?
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| is_skill_name(name))
            // Followed: a skill is often a link to where another tool keeps it. What it leads to is checked per file.
            .filter(|name| fs::symlink_metadata(real.join(name).join(SKILL_FILE)).is_ok())
            .collect();

        names.sort();

        Ok(names)
    }

    /// The prompt's text: which skills, by full path, where a link really leads, and what leaves the computer.
    pub fn detail(&self) -> String {
        let mut lines: Vec<String> = self
            .skills
            .iter()
            .map(|skill| {
                let path = self.home.join(skill.relative());

                match &skill.resolved {
                    Resolved::At(real, _) if *real != path => {
                        format!("  {} (links to {})", path.display(), real.display())
                    }
                    Resolved::At(..) => format!("  {}", path.display()),
                    Resolved::Missing => format!("  {} (not there)", path.display()),
                    Resolved::Refused(reason) => {
                        format!("  {} (refused: {reason})", path.display())
                    }
                }
            })
            .collect();

        lines.extend(self.unread.iter().map(|(folder, reason)| {
            format!(
                "  {} (refused: {reason})",
                self.home.join(folder.relative).display()
            )
        }));

        if self.unlisted > 0 {
            lines.push(format!("  and {} more, not listed", self.unlisted));
        }

        if lines.is_empty() {
            lines.push("  none".into());
        }

        let lines = lines.join("\n");

        if self.reads {
            format!("Send the text of these skills to Neore:\n{lines}")
        } else {
            format!(
                "Tell Neore which skills are on this computer (name, description, size and a fingerprint; not their text):\n{lines}"
            )
        }
    }

    /// Runs the request against the shared folders saved now (`current`, canonical) as well as those it was planned with.
    pub fn run(&self, current: &[PathBuf]) -> String {
        let roots: Vec<PathBuf> = self.roots.iter().chain(current).cloned().collect();
        let mut entries: Vec<Value> = self
            .skills
            .iter()
            .map(|skill| self.entry(skill, &roots))
            .collect();

        fit(&mut entries);

        // A list has no text to leave out: past the cap its last entries go, and are counted with the rest.
        let mut unlisted = self.unlisted;

        loop {
            let answer = json!({ "skills": entries, "unlisted": unlisted }).to_string();

            if answer.len() <= crate::actions::MAX_OUTPUT_BYTES || entries.pop().is_none() {
                return answer;
            }

            unlisted += 1;
        }
    }

    fn entry(&self, skill: &Skill, roots: &[PathBuf]) -> Value {
        let mut entry = json!({
            "folder": skill.folder.id,
            "name": skill.name,
            "path": format!("~/{}", skill.relative()),
        });
        let now = resolve_file(&self.home, &skill.relative(), &MARKDOWN, roots);
        let beside = match &now {
            Resolved::At(real, _) => files_beside(real),
            _ => 0,
        };
        let text = match reopen(&skill.resolved, now, &self.home) {
            Err(Resolved::Refused(reason)) => Err(("refused", Some(reason))),
            Err(_) => Err(("missing", None)),
            Ok((_, size)) if size > MAX_FILE_BYTES => {
                entry["size"] = json!(size);

                Err(("too_large", None))
            }
            Ok((handle, size)) => {
                entry["size"] = json!(size);
                read_text(handle).map_err(|reason| ("refused", Some(reason)))
            }
        };

        match text {
            Err((status, reason)) => {
                entry["status"] = json!(status);

                if let Some(reason) = reason {
                    entry["reason"] = json!(reason);
                }
            }
            Ok(text) => {
                let (title, description) = front_matter(&text);

                entry["sha256"] = json!(to_hex(&Sha256::digest(text.as_bytes())));
                entry["otherFiles"] = json!(beside);

                if let Some(title) = title {
                    entry["title"] = json!(title);
                }

                if let Some(description) = description {
                    entry["description"] = json!(description);
                }

                if self.reads {
                    entry["status"] = json!("read");
                    entry["text"] = json!(text);
                } else {
                    entry["status"] = json!("found");
                }
            }
        }

        debug_assert!(self.reads || without_text(&entry) == entry);

        entry
    }
}

/// How many other things lie in the skill's folder: they are not read, and the person is told so.
fn files_beside(file: &Path) -> usize {
    file.parent()
        .and_then(|folder| fs::read_dir(folder).ok())
        .map_or(0, |entries| {
            entries
                .flatten()
                .filter(|entry| {
                    entry.file_name() != SKILL_FILE
                        && !entry.file_name().to_string_lossy().starts_with('.')
                })
                .take(1000)
                .count()
        })
}

/// `name` and `description` of the block between the first two `---` lines, each on one line, cut to what a list shows. A value
/// continued on indented lines (`>`, `|`, or a plain one) is joined. Only for the list: the app parses the whole file itself.
fn front_matter(text: &str) -> (Option<String>, Option<String>) {
    let mut lines = text.trim_start_matches('\u{feff}').lines();

    if lines.next().map(str::trim_end) != Some("---") {
        return (None, None);
    }

    let block: Vec<&str> = lines.take_while(|line| line.trim_end() != "---").collect();
    let value = |key: &str| {
        let at = block.iter().position(|line| {
            line.strip_prefix(key)
                .is_some_and(|rest| rest.starts_with(':'))
        })?;
        let first = block[at][key.len() + 1..].trim();
        let mut value = if matches!(first.trim_end_matches(['+', '-']), ">" | "|") {
            String::new()
        } else {
            first.to_owned()
        };

        for line in block[at + 1..]
            .iter()
            .take_while(|line| line.starts_with([' ', '\t']) || line.trim().is_empty())
        {
            value.push(' ');
            value.push_str(line.trim());
        }

        let value = value.trim();
        let unquoted = ['"', '\'']
            .into_iter()
            .find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote))
            .unwrap_or(value);
        let shown: String = unquoted
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .filter(|letter| !letter.is_control())
            .take(MAX_DESCRIPTION)
            .collect();

        (!shown.is_empty()).then_some(shown)
    };

    (value("name"), value("description"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn home(name: &str) -> TestDir {
        TestDir::new(name).canonical()
    }

    fn put(home: &TestDir, path: &str, text: &str) {
        let file = home.path().join(path);

        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn run(home: &TestDir, tool: &str, input: &Value, roots: &[PathBuf]) -> Value {
        let request = plan(tool, input, Some(home.path().to_owned()), roots).unwrap();

        serde_json::from_str(&request.run(roots)).unwrap()
    }

    const REVIEW: &str = "---\nname: Review\ndescription: >\n  Reviews a diff\n  line by line.\n---\n\nRead the diff.\n";

    #[test]
    fn lists_names_and_descriptions_without_the_text_and_reads_only_what_was_picked() {
        let home = home("skills-list");

        put(&home, ".claude/skills/review/SKILL.md", REVIEW);
        put(&home, ".claude/skills/review/scripts/run.sh", "echo secret");
        put(&home, ".claude/skills/plain/SKILL.md", "No front matter.");
        put(&home, ".codex/skills/.system/SKILL.md", "hidden");
        put(&home, ".codex/skills/no-skill/README.md", "nothing here");
        put(
            &home,
            ".agents/skills/fmt/SKILL.md",
            "---\nname: \"Format\"\ndescription: Formats code\n---\n",
        );

        let request = plan(LIST_TOOL, &json!({}), Some(home.path().to_owned()), &[]).unwrap();

        assert!(request.detail().contains("not their text"));

        let answer = request.run(&[]);

        assert!(!answer.contains("Read the diff") && !answer.contains("echo secret"));

        let listed: Value = serde_json::from_str(&answer).unwrap();
        let names: Vec<_> = listed["skills"]
            .as_array()
            .unwrap()
            .iter()
            .map(|skill| {
                (
                    skill["folder"].as_str().unwrap(),
                    skill["name"].as_str().unwrap(),
                )
            })
            .collect();

        assert_eq!(
            names,
            [("agents", "fmt"), ("claude", "plain"), ("claude", "review")]
        );

        let review = &listed["skills"][2];

        assert_eq!(review["title"], "Review");
        assert_eq!(review["description"], "Reviews a diff line by line.");
        assert_eq!(review["otherFiles"], 1);
        assert_eq!(review["status"], "found");
        assert_eq!(listed["skills"][0]["title"], "Format");

        let read = run(
            &home,
            READ_TOOL,
            &json!({ "skills": [{ "folder": "claude", "name": "review" }, { "folder": "codex", "name": "gone" }] }),
            &[],
        );

        assert_eq!(read["skills"][0]["text"], REVIEW);
        // The fingerprint is the one the list gave, so the app can tell that nothing changed in between.
        assert_eq!(read["skills"][0]["sha256"], review["sha256"]);
        assert_eq!(read["skills"][1]["status"], "missing");
    }

    #[test]
    fn takes_no_path_and_no_unknown_folder() {
        let home = home("skills-picks");

        for skills in [
            json!([]),
            json!([{ "folder": "claude", "name": "../../.ssh" }]),
            json!([{ "folder": "claude", "name": "a/b" }]),
            json!([{ "folder": "claude", "name": ".system" }]),
            json!([{ "folder": "claude", "name": "" }]),
            json!([{ "folder": "/etc", "name": "review" }]),
            json!([{ "name": "review" }]),
            json!([{ "folder": "claude", "name": "a" }, { "folder": "claude", "name": "a" }]),
            json!((0..=MAX_PICKED)
                .map(|index| json!({ "folder": "claude", "name": index.to_string() }))
                .collect::<Vec<_>>()),
        ] {
            assert!(
                plan(
                    READ_TOOL,
                    &json!({ "skills": skills }),
                    Some(home.path().to_owned()),
                    &[]
                )
                .is_err(),
                "{skills}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn follows_a_link_inside_the_home_folder_and_none_that_leaves_it_or_enters_a_shared_one() {
        use std::os::unix::fs::symlink;

        let outside = home("skills-outside");
        let home = home("skills-links");
        let shared = home.path().join("work");

        put(&home, ".agents/skills/review/SKILL.md", REVIEW);
        put(&home, "work/planted/SKILL.md", "from the agent");
        put(&outside, "far/SKILL.md", "somebody else's");
        put(&outside, "skills/theirs/SKILL.md", "somebody else's");
        fs::create_dir_all(home.path().join(".claude/skills")).unwrap();
        symlink(
            home.path().join(".agents/skills/review"),
            home.path().join(".claude/skills/review"),
        )
        .unwrap();
        symlink(
            shared.join("planted"),
            home.path().join(".claude/skills/planted"),
        )
        .unwrap();
        symlink(
            outside.path().join("far"),
            home.path().join(".claude/skills/far"),
        )
        .unwrap();
        symlink(outside.path(), home.path().join(".cursor")).unwrap();

        let roots = [shared];
        let request = plan(LIST_TOOL, &json!({}), Some(home.path().to_owned()), &roots).unwrap();
        let listed: Value = serde_json::from_str(&request.run(&roots)).unwrap();
        let status = |name: &str| {
            listed["skills"]
                .as_array()
                .unwrap()
                .iter()
                .find(|skill| skill["folder"] == "claude" && skill["name"] == name)
                .map(|skill| skill["status"].clone())
        };

        assert_eq!(status("review"), Some(json!("found")));
        assert_eq!(status("planted"), Some(json!("refused")));
        assert_eq!(status("far"), Some(json!("refused")));
        assert!(request.detail().contains("links to"));
        assert!(request.detail().contains(".cursor/skills (refused"));
        assert!(!request.run(&roots).contains("somebody else's"));
    }

    #[test]
    fn refuses_a_skill_that_changed_place_after_it_was_approved() {
        let home = home("skills-swapped");
        let input = json!({ "skills": [{ "folder": "claude", "name": "review" }] });

        put(&home, ".claude/skills/review/SKILL.md", REVIEW);

        let request = plan(READ_TOOL, &input, Some(home.path().to_owned()), &[]).unwrap();

        // Moved, not removed: a freed file id can go to the next file made.
        fs::rename(
            home.path().join(".claude/skills/review/SKILL.md"),
            home.path().join(".claude/skills/review/other.md"),
        )
        .unwrap();
        put(&home, ".claude/skills/review/SKILL.md", "another file");

        let answer = request.run(&[]);

        if cfg!(unix) {
            assert!(!answer.contains("another file"), "{answer}");
        }

        // Too large to read, and a list past the cap, are said and not cut.
        put(
            &home,
            ".claude/skills/huge/SKILL.md",
            &"x".repeat(MAX_FILE_BYTES as usize + 1),
        );

        for index in 0..MAX_LISTED + 5 {
            put(
                &home,
                &format!(".codex/skills/s{index:03}/SKILL.md"),
                &format!("---\nname: s\ndescription: {}\n---\n", "d".repeat(400)),
            );
        }

        let answer = plan(LIST_TOOL, &json!({}), Some(home.path().to_owned()), &[])
            .unwrap()
            .run(&[]);
        let listed: Value = serde_json::from_str(&answer).unwrap();
        let shown = listed["skills"].as_array().unwrap();

        assert!(answer.len() <= crate::actions::MAX_OUTPUT_BYTES);
        assert_eq!(shown[0]["status"], "too_large");
        assert_eq!(
            shown.len() as u64 + listed["unlisted"].as_u64().unwrap(),
            MAX_LISTED as u64 + 7
        );
    }
}
