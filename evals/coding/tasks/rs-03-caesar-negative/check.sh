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
use textkit::caesar::caesar;

#[test]
fn shifts() {
    assert_eq!(caesar("abc", -1), "zab");
    assert_eq!(caesar("abc", -27), "zab");
    assert_eq!(caesar("abc", 29), "def");
    assert_eq!(caesar("Hello, World", 3), "Khoor, Zruog");
    assert_eq!(caesar("Khoor, Zruog", -3), "Hello, World");
}
HIDDEN
run_suite hidden
echo "EVAL-CHECK-PASSED $nonce"
