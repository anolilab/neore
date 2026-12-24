//! Which of a server's addresses a connection dials. A server is paired under one address, and that address stays its
//! identity (its pinned key, its account). The person can add others in the local window: the same machine on the
//! office network, on Tailscale or on NetBird. The first one that answers quickly AND proves it is the paired server is
//! used; with none, the paired address is, as without this list.
//!
//! An address proves nothing: on another network the same private address is another machine. So a route is taken only
//! when it presents a key already pinned for the server, nothing is asked and nothing is pinned here, and ssh then
//! checks the same key itself under the paired name (`HostKeyAlias`).

use std::net::{TcpStream, ToSocketAddrs};
use std::sync::mpsc::channel;
use std::thread;
use std::time::{Duration, Instant};

use crate::ssh::{pinned_keys, scan_keys_within, SshPaths, Target};

/// Other addresses one server may have.
pub const MAX_ALTERNATES: usize = 4;
/// How long an address gets to accept a connection before the next one is taken: a route nobody can reach must not be felt.
const PROBE: Duration = Duration::from_millis(1500);
/// How long one that accepted gets to present its keys.
const KEY_SECONDS: u32 = 3;

/// Checks and tidies a new list of other addresses for the server at `target`: each a plain address, none twice, and
/// not the paired one.
pub fn validate(target: &Target, addresses: &[String]) -> Result<Vec<String>, String> {
    let mut valid: Vec<String> = Vec::new();

    for address in addresses.iter().map(|address| address.trim()) {
        if address.is_empty()
            || address == target.address
            || valid.iter().any(|seen| seen == address)
        {
            continue;
        }

        Target {
            address: address.to_owned(),
            ..target.clone()
        }
        .validate()
        .map_err(|_| format!("{address}: that is not a server address"))?;
        valid.push(address.to_owned());
    }

    if valid.len() > MAX_ALTERNATES {
        return Err(format!("at most {MAX_ALTERNATES} other addresses"));
    }

    Ok(valid)
}

/// `target` with the route a connection made now should take.
pub fn choose(target: &Target, paths: &SshPaths) -> Target {
    choose_with(target, paths, &answers, &|routed| {
        scan_keys_within(routed, KEY_SECONDS).unwrap_or_default()
    })
}

fn choose_with(
    target: &Target,
    paths: &SshPaths,
    answers: &(dyn Fn(&str, u16) -> bool + Sync),
    keys: &dyn Fn(&Target) -> Vec<crate::ssh::HostKey>,
) -> Target {
    let direct = Target {
        route: None,
        ..target.clone()
    };

    if target.alternates.is_empty() {
        return direct;
    }

    let pinned = pinned_keys(paths, &target.host_spec());

    // The first connection is the paired address's: it is the one the person is asked to trust.
    if pinned.is_empty() {
        return direct;
    }

    // All at once, so four dead addresses cost one probe and not four.
    let reachable: Vec<bool> = thread::scope(|scope| {
        let probes: Vec<_> = target
            .alternates
            .iter()
            .map(|address| scope.spawn(move || answers(address, target.port)))
            .collect();

        probes
            .into_iter()
            .map(|probe| probe.join().unwrap_or(false))
            .collect()
    });

    target
        .alternates
        .iter()
        .zip(reachable)
        .filter(|(_, reachable)| *reachable)
        .map(|(address, _)| Target {
            route: Some(address.clone()),
            ..target.clone()
        })
        .find(|routed| keys(routed).iter().any(|key| pinned.contains(key)))
        .unwrap_or(direct)
}

/// Whether something accepts a connection at `address` within [`PROBE`]. The name is resolved on a thread of its own:
/// a resolver that hangs is left behind, not waited for.
fn answers(address: &str, port: u16) -> bool {
    let started = Instant::now();
    let (sender, receiver) = channel();
    let name = address.to_owned();

    thread::spawn(move || {
        let _ = sender.send(
            (name.as_str(), port)
                .to_socket_addrs()
                .map(Iterator::collect::<Vec<_>>)
                .unwrap_or_default(),
        );
    });

    receiver
        .recv_timeout(PROBE)
        .unwrap_or_default()
        .iter()
        .any(|socket| {
            let left = PROBE.saturating_sub(started.elapsed());

            !left.is_zero() && TcpStream::connect_timeout(socket, left).is_ok()
        })
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::sync::Mutex;

    use super::*;
    use crate::ssh::HostKey;
    use crate::test_dir::TestDir;

    fn target(alternates: &[&str]) -> Target {
        Target {
            address: "build.example.com".into(),
            alternates: alternates.iter().map(|&address| address.into()).collect(),
            forward_agent: false,
            identity_file: None,
            port: 2222,
            route: None,
            user: "deploy".into(),
        }
    }

    fn key(blob: &str) -> HostKey {
        HostKey {
            blob: blob.into(),
            key_type: "ssh-ed25519".into(),
        }
    }

    fn pinned(dir: &TestDir) -> SshPaths {
        let paths = SshPaths::under(dir.path(), None);

        std::fs::create_dir_all(paths.known_hosts.parent().unwrap()).unwrap();
        std::fs::write(
            &paths.known_hosts,
            "[build.example.com]:2222 ssh-ed25519 AAAAserver\n",
        )
        .unwrap();

        paths
    }

    #[test]
    fn takes_the_first_address_that_answers_with_the_pinned_key() {
        let dir = TestDir::new("route-first");
        let paths = pinned(&dir);
        let asked = Mutex::new(Vec::new());
        let chosen = choose_with(
            &target(&["10.0.0.9", "192.168.1.7", "100.100.1.2"]),
            &paths,
            &|address, port| port == 2222 && address != "10.0.0.9",
            &|routed| {
                let address = routed.route.clone().unwrap();

                asked.lock().unwrap().push(address.clone());
                // The office address is somebody else's machine on this network.
                vec![key(if address == "192.168.1.7" {
                    "AAAAother"
                } else {
                    "AAAAserver"
                })]
            },
        );

        assert_eq!(chosen.route.as_deref(), Some("100.100.1.2"));
        assert_eq!(chosen.dial(), "100.100.1.2");
        assert_eq!(chosen.host_spec(), "[build.example.com]:2222");
        // One that did not answer is not asked for its key.
        assert_eq!(*asked.lock().unwrap(), ["192.168.1.7", "100.100.1.2"]);
    }

    #[test]
    fn falls_back_to_the_paired_address() {
        let dir = TestDir::new("route-fallback");
        let paths = pinned(&dir);
        let stale = Target {
            route: Some("192.168.1.7".into()),
            ..target(&["192.168.1.7"])
        };

        for (reachable, blob) in [(false, "AAAAserver"), (true, "AAAAother")] {
            let chosen = choose_with(&stale, &paths, &|_, _| reachable, &|_| vec![key(blob)]);

            assert_eq!(chosen.route, None);
            assert_eq!(chosen.dial(), "build.example.com");
        }
    }

    #[test]
    fn never_dials_another_address_before_the_server_is_trusted() {
        let dir = TestDir::new("route-unpinned");
        let chosen = choose_with(
            &target(&["192.168.1.7"]),
            &SshPaths::under(dir.path(), None),
            &|_, _| panic!("probed before the server was trusted"),
            &|_| Vec::new(),
        );

        assert_eq!(chosen.route, None);
    }

    #[test]
    fn a_probe_sees_a_listener_and_gives_up_on_a_closed_port() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        assert!(answers("127.0.0.1", port));
        drop(listener);
        assert!(!answers("127.0.0.1", port));
        assert!(!answers("no-such-host.invalid", port));
    }

    #[test]
    fn a_list_of_addresses_is_checked_and_tidied() {
        let target = target(&[]);
        let list = |addresses: &[&str]| {
            validate(
                &target,
                &addresses.iter().map(|&a| a.to_owned()).collect::<Vec<_>>(),
            )
        };

        assert_eq!(
            list(&[
                " 192.168.1.7 ",
                "",
                "build.example.com",
                "192.168.1.7",
                "box.netbird.cloud"
            ]),
            Ok(vec!["192.168.1.7".into(), "box.netbird.cloud".into()])
        );
        assert!(list(&["-oProxyCommand=x"]).is_err());
        assert!(list(&["a b"]).is_err());
        assert!(list(&["a", "b", "c", "d", "e"]).is_err());
    }
}
