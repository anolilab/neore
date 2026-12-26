//! What an update of a coding agent keeps of the worktrees of its folders, and what ends that.

use std::fs;

use super::fixtures::*;
use super::*;
use crate::acp::AcpUpdate;

/// What an install of another version does to the approvals.
fn update_agent(world: &World) {
    world
        .state
        .change_settings(|settings| {
            drop_updated_approvals(settings, "agent");
            prune(settings);

            Ok(())
        })
        .unwrap();
}

fn grant(world: &World, agent_key: &str) {
    world
        .state
        .acp_update(AcpUpdate::Grant {
            agent_key: agent_key.into(),
            folder: world.repo.to_string_lossy().into_owned(),
        })
        .unwrap();
}

fn revoke(world: &World, agent_key: &str) {
    world
        .state
        .acp_update(AcpUpdate::Revoke {
            agent_key: agent_key.into(),
            folder_id: world.folder_id.clone(),
        })
        .unwrap();
}

/// Another agent, approved for the same folder.
fn add_second_agent(world: &World) {
    world
        .state
        .acp_update(AcpUpdate::SaveAgent {
            args: Vec::new(),
            command: "/bin/second".into(),
            key: "second".into(),
            label: "Second".into(),
        })
        .unwrap();
    grant(world, "second");
}

#[test]
fn an_update_keeps_the_worktrees_when_the_other_agent_is_withdrawn_before_the_new_approval() {
    let world = registered("updated-two-agents");

    add_second_agent(&world);
    update_agent(&world);
    revoke(&world, "second");
    assert_eq!(world.state.settings().acp_worktrees.len(), 1);

    // Approved again, nothing is remembered: withdrawn now, the worktrees go.
    grant(&world, "agent");
    assert_eq!(world.state.settings().acp_worktrees.len(), 1);
    revoke(&world, "agent");
    assert!(world.state.settings().acp_worktrees.is_empty());
}

#[test]
fn what_an_update_kept_goes_with_the_agent_the_approval_or_the_folder() {
    for change in ["remove", "program", "withdraw", "moved", "link"] {
        let world = registered(&format!("updated-{change}"));
        let elsewhere = world.repo.with_file_name("elsewhere");

        update_agent(&world);
        assert_eq!(world.state.settings().acp_worktrees.len(), 1, "{change}");

        match change {
            "remove" => {
                world
                    .state
                    .acp_update(AcpUpdate::RemoveAgent {
                        key: "agent".into(),
                    })
                    .unwrap();
            }
            "program" => {
                world
                    .state
                    .acp_update(AcpUpdate::SaveAgent {
                        args: Vec::new(),
                        command: "/bin/other".into(),
                        key: "agent".into(),
                        label: "Agent".into(),
                    })
                    .unwrap();
            }
            "withdraw" => revoke(&world, "agent"),
            _ => {
                fs::rename(&world.repo, &elsewhere).unwrap();

                if change == "link" {
                    std::os::unix::fs::symlink(&elsewhere, &world.repo).unwrap();
                }

                // Any later change of the approvals finds the folder gone.
                revoke(&world, "another");
            }
        }

        let settings = world.state.settings();

        assert!(settings.acp_worktrees.is_empty(), "{change}");
        assert!(settings.acp_updated_folders.is_empty(), "{change}");
    }
}

#[test]
fn a_folder_on_a_drive_that_is_not_connected_is_not_gone() {
    let world = registered("updated-away");
    let drive = world.repo.parent().unwrap();
    let away = drive.with_file_name("away");

    // Away during the update itself, and during a later change of the approvals.
    fs::rename(drive, &away).unwrap();
    update_agent(&world);
    revoke(&world, "another");
    assert_eq!(world.state.settings().acp_worktrees.len(), 1);

    fs::rename(&away, drive).unwrap();
    grant(&world, "agent");
    assert_eq!(world.state.settings().acp_worktrees.len(), 1);
}

#[test]
fn what_an_update_kept_goes_with_the_last_worktree_of_the_folder() {
    let world = registered("updated-last");

    add_second_agent(&world);
    update_agent(&world);
    assert!(world
        .state
        .acp_worktree_unregister(&world.folder_id, ID)
        .unwrap());

    // One made since belongs to the other agent's approval alone.
    switch(&world.state, &world.folder_id, true);
    world
        .state
        .acp_worktree_register(&registration(&world))
        .unwrap();
    revoke(&world, "second");
    assert!(world.state.settings().acp_worktrees.is_empty());
}
