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
