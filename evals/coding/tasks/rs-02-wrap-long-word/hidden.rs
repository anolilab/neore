use textkit::wrap::wrap;

#[test]
fn wraps() {
    assert_eq!(wrap("hello world", 5), vec!["hello", "world"]);
    assert_eq!(wrap("a b c", 3), vec!["a b", "c"]);
    assert_eq!(wrap("extraordinarily x", 5), vec!["extraordinarily", "x"]);
    assert_eq!(wrap("x extraordinarily y", 5), vec!["x", "extraordinarily", "y"]);
    assert!(wrap("", 5).is_empty());
}
