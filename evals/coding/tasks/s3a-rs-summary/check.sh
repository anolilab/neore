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
use textkit::stats::{distinct_words, longest_word};
use textkit::summary::summarize;

#[test]
fn summary() {
    assert_eq!(longest_word("a, bbb! cc ddd"), Some("bbb".to_string()));
    assert_eq!(longest_word("  "), None);
    assert_eq!(distinct_words("Hello, hello world!"), 2);
    assert_eq!(distinct_words("... ,,,"), 0);
    let s = summarize("Hello, world hello");
    assert_eq!((s.words, s.distinct), (3, 2));
    assert_eq!(s.longest.as_deref(), Some("Hello"));
    assert_eq!(s.to_string(), "words=3 distinct=2 longest=Hello avg=5.33");
    assert_eq!(summarize("").to_string(), "words=0 distinct=0 longest=- avg=0.00");
}
HIDDEN
run_suite hidden
echo "EVAL-CHECK-PASSED $nonce"
