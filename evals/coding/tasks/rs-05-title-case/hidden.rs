use textkit::case::title_case;

#[test]
fn titles() {
    assert_eq!(title_case("HELLO wORLD"), "Hello World");
    assert_eq!(title_case("one"), "One");
    assert_eq!(title_case(""), "");
}
