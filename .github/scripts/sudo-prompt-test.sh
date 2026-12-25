#!/usr/bin/env bash
# The installed `sudo` with the password from Neore's window (the ignored test of `packages/device-core/tests/sudo.rs`): a throwaway
# user with a password, since the runner's own user needs none. For a CI runner only: it adds an administrator.
set -euo pipefail

[ -n "${GITHUB_ACTIONS:-}" ] || { echo "runs on a CI runner only: it adds a user who may use sudo" >&2; exit 1; }

user=neoresudo
password="ci-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
folder=/tmp/neore-sudo-test
manifest=packages/device-core/Cargo.toml

case "$(uname -s)" in
    Linux)
        sudo useradd --create-home --groups sudo "$user"
        printf '%s:%s\n' "$user" "$password" | sudo chpasswd
        ;;
    Darwin) sudo sysadminctl -addUser "$user" -password "$password" -admin ;;
    *) echo "no sudo here" >&2; exit 1 ;;
esac

# The host as it ships: without the default features.
cargo build --manifest-path "$manifest" --no-default-features --bin neore-host
mkdir -p "$folder"
cp packages/device-core/target/debug/neore-host "$folder/neore-host"
test_program="$(cargo test --manifest-path "$manifest" --test sudo --no-run --message-format=json | jq -r 'select(.profile.test == true and .target.name == "sudo") | .executable' | tail -1)"
cp "$test_program" "$folder/tests"
chmod -R a+rX "$folder"

# From a folder the new user can read: the runner's own is closed to others.
cd /
sudo -u "$user" -H env TMPDIR=/tmp NEORE_HOST="$folder/neore-host" NEORE_SUDO_TYPED="$password" "$folder/tests" --ignored --exact the_real_sudo_takes_the_password_and_runs_the_command
