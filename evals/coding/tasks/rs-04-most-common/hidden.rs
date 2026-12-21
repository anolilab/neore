use textkit::stats::most_common;

#[test]
fn most_common_word() {
    assert_eq!(most_common("the cat the dog"), Some("the".to_string()));
    assert_eq!(most_common("a b b a"), Some("a".to_string()));
    assert_eq!(most_common("Hi, hi! HI?"), Some("hi".to_string()));
    assert_eq!(most_common(""), None);
}
