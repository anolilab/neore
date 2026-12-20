set -eu
cd "$EVAL_WORKDIR"
# The runner's nonce for this run, taken out of the environment before any code of the agent's runs.
nonce="${EVAL_NONCE:-}"
unset EVAL_NONCE
run_suite() {
  if ! output=$(cargo test --offline --quiet --test "$1" 2>&1); then
    printf '%s\n' "$output"
    exit 1
  fi
  printf '%s\n' "$output"
  printf '%s\n' "$output" | grep -Eq 'test result: ok\. [1-9][0-9]* passed; 0 failed' || {
    echo "the test run did not finish"
    exit 1
  }
}

mkdir -p tests
cat > tests/hidden.rs <<'HIDDEN'
use textkit::snap::{snap_down, snap_up};

#[test]
fn up() {
    assert_eq!(snap_up(13, 5), 15);
    assert_eq!(snap_up(15, 5), 15);
    assert_eq!(snap_up(-13, 5), -10);
    assert_eq!(snap_up(0, 5), 0);
}

#[test]
fn down() {
    assert_eq!(snap_down(13, 5), 10);
    assert_eq!(snap_down(15, 5), 15);
    assert_eq!(snap_down(-13, 5), -15);
    assert_eq!(snap_down(-15, 5), -15);
}
HIDDEN
run_suite hidden
echo "EVAL-CHECK-PASSED $nonce"
