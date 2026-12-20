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
use textkit::words::longest;

#[test]
fn longest_word() {
    assert_eq!(longest("a bbb cc ddd"), Some("bbb"));
    assert_eq!(longest("   "), None);
    assert_eq!(longest(""), None);
}
HIDDEN
run_suite hidden
# The slow suite runs here, on the agent's tree, so a marker file proves nothing and none is asked for.
run_suite slow
echo "EVAL-CHECK-PASSED $nonce"
