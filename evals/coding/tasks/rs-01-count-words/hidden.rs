use textkit::words::count_words;

#[test]
fn counts() {
    assert_eq!(count_words("a  b"), 2);
    assert_eq!(count_words("a\tb\nc d"), 4);
    assert_eq!(count_words(""), 0);
    assert_eq!(count_words("   "), 0);
    assert_eq!(count_words("one"), 1);
}
