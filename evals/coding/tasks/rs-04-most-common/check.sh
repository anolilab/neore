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
use textkit::stats::most_common;

#[test]
fn most_common_word() {
    assert_eq!(most_common("the cat the dog"), Some("the".to_string()));
    assert_eq!(most_common("a b b a"), Some("a".to_string()));
    assert_eq!(most_common("Hi, hi! HI?"), Some("hi".to_string()));
    assert_eq!(most_common(""), None);
}
HIDDEN
run_suite hidden
echo "EVAL-CHECK-PASSED $nonce"
