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
use textkit::wrap::wrap;

#[test]
fn wraps() {
    assert_eq!(wrap("hello world", 5), vec!["hello", "world"]);
    assert_eq!(wrap("a b c", 3), vec!["a b", "c"]);
    assert_eq!(wrap("extraordinarily x", 5), vec!["extraordinarily", "x"]);
    assert_eq!(wrap("x extraordinarily y", 5), vec!["x", "extraordinarily", "y"]);
    assert!(wrap("", 5).is_empty());
}
HIDDEN
run_suite hidden
echo "EVAL-CHECK-PASSED $nonce"
