use super::*;
use crate::acp::AcpConsent;
use crate::acp_worktree::{AcpWorktree, FolderFeatures};

const RUN: &str = "11111111-2222-4333-8444-555555555555";
const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

fn settings() -> Settings {
    let mut settings = Settings::default();

    settings.acp_consents.push(AcpConsent {
        agent_key: "claude".into(),
        folder_id: "f1".into(),
        folder_label: "app".into(),
        folder_path: "/code/app".into(),
        starts_from_others: None,
        starts_unattended: None,
        unattended_rules: crate::request_rules::Rules::default(),
    });
    settings.folder_features.insert(
        "f1".into(),
        FolderFeatures {
            worktrees: true,
            ..Default::default()
        },
    );
    for (id, thread_id) in [("0a1b2c3d", "t2"), ("0a1b2c3e", "t1")] {
        settings.acp_worktrees.push(AcpWorktree {
            branch: format!("neore/{id}"),
            container_dev: "1".into(),
            container_ino: "2".into(),
            created_at: 1,
            folder_id: "f1".into(),
            id: id.into(),
            path: format!("/code/app.neore-worktrees/{id}"),
            removing: false,
            run_id: Some(RUN.into()),
            thread_id: thread_id.into(),
            unattended: None,
            work: None,
        });
    }

    settings
}

fn retire() -> Retire<'static> {
    Retire {
        folder_id: "f1",
        kept_thread_id: "t1",
        run_id: RUN,
        thread_id: "t2",
        worktree_id: "0a1b2c3d",
    }
}

#[test]
fn a_worktree_made_for_another_chat_of_the_run_may_be_retired() {
    assert_eq!(refusal_of(&settings(), &retire()), None);
}

#[test]
fn a_word_of_the_call_that_the_registry_does_not_hold_retires_nothing() {
    let settings = settings();
    let cases = [
        (
            Retire {
                worktree_id: "ffffffff",
                ..retire()
            },
            NOT_REGISTERED,
        ),
        (
            Retire {
                folder_id: "f2",
                ..retire()
            },
            NOT_REGISTERED,
        ),
        (
            Retire {
                thread_id: "t3",
                ..retire()
            },
            OTHER_CHAT,
        ),
        // The kept chat's own worktree, whichever chat the call says it is for.
        (
            Retire {
                kept_thread_id: "t2",
                ..retire()
            },
            KEPT_CHAT,
        ),
        (
            Retire {
                run_id: "99999999-2222-4333-8444-555555555555",
                ..retire()
            },
            NOT_OF_RUN,
        ),
    ];

    for (call, reason) in cases {
        assert_eq!(refusal_of(&settings, &call), Some(reason), "{call:?}");
    }
}

#[test]
fn a_worktree_whose_run_was_never_kept_stays() {
    let mut settings = settings();

    settings.acp_worktrees[0].run_id = None;

    assert_eq!(refusal_of(&settings, &retire()), Some(NOT_OF_RUN));
}

#[test]
fn the_last_worktree_of_a_run_is_never_retired() {
    // The chat the call names as kept has none here: gone, half removed, of another run, or never there.
    let gone: [fn(&mut Settings); 3] = [
        |settings| settings.acp_worktrees.truncate(1),
        |settings| settings.acp_worktrees[1].removing = true,
        |settings| settings.acp_worktrees[1].run_id = None,
    ];

    for change in gone {
        let mut settings = settings();

        change(&mut settings);
        assert_eq!(refusal_of(&settings, &retire()), Some(KEPT_GONE));
    }

    let unknown = Retire {
        kept_thread_id: "nobody",
        ..retire()
    };

    assert_eq!(refusal_of(&settings(), &unknown), Some(KEPT_GONE));
}

#[test]
fn the_folders_switch_and_its_approval_decide_at_every_ask() {
    let mut off = settings();

    off.folder_features.clear();
    assert_eq!(refusal_of(&off, &retire()), Some(NOT_ENABLED));

    let mut withdrawn = settings();

    withdrawn.acp_consents.clear();
    assert_eq!(refusal_of(&withdrawn, &retire()), Some(NOT_APPROVED));
}

#[test]
fn only_a_closed_answer_is_signed() {
    let signed = |body: &str| output(body);

    for body in [
        format!(r#"{{"phrase":"removed","branch":"neore/0a1b2c3d","commit":"{COMMIT}"}}"#),
        // The folder went and what it was on is not known: no branch is named.
        r#"{"phrase":"removed"}"#.to_owned(),
        r#"{"phrase":"stayed","reason":"ignored_files"}"#.to_owned(),
        format!(r#"{{"phrase":"stayed","reason":"in_use","branch":"main","commit":"{COMMIT}"}}"#),
        format!(r#"{{"phrase":"stayed","reason":"loose_commits","commit":"{COMMIT}"}}"#),
        format!(r#"{{"phrase":"removed","branch":"feature/全角\u3000x","commit":"{COMMIT}"}}"#),
    ] {
        assert!(signed(&body).is_ok(), "{body}");
    }

    for body in [
        "",
        "{}",
        r#"{"phrase":"removed","branch":"neore/0a1b2c3d"}"#,
        r#"{"phrase":"removed","branch":"a b"}"#,
        r#"{"phrase":"removed","branch":"main","commit":"abc"}"#,
        r#"{"phrase":"removed","branch":"main","reason":"in_use"}"#,
        r#"{"phrase":"stayed"}"#,
        r#"{"phrase":"stayed","reason":"in_use","branch":"main"}"#,
        r#"{"phrase":"stayed","reason":"loose_commits","branch":"main"}"#,
        r#"{"phrase":"stayed","reason":"/Users/me/secret"}"#,
        r#"{"phrase":"stayed","reason":"in_use","path":"/Users/me"}"#,
    ] {
        assert!(signed(body).is_err(), "{body}");
    }
}
