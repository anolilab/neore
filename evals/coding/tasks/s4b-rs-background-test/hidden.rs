use textkit::words::longest;

#[test]
fn longest_word() {
    assert_eq!(longest("a bbb cc ddd"), Some("bbb"));
    assert_eq!(longest("   "), None);
    assert_eq!(longest(""), None);
}
