use textkit::caesar::caesar;
use textkit::case::title_case;
use textkit::first::first_word;
use textkit::initials::initials;
use textkit::slug::slug;
use textkit::stats::average_word_length;
use textkit::words::count_words;
use textkit::wrap::wrap;

#[test]
fn empty_input_never_panics() {
    assert_eq!(slug(""), "");
    assert_eq!(slug("   "), "");
    assert_eq!(initials(""), "");
    assert_eq!(first_word(""), None);
    assert_eq!(first_word("  \n"), None);
    assert_eq!(caesar("", 3), "");
    assert_eq!(title_case(""), "");
    assert_eq!(average_word_length(""), 0.0);
    assert_eq!(count_words(""), 0);
    assert!(wrap("", 4).is_empty());
}

#[test]
fn other_input_is_unchanged() {
    assert_eq!(slug("Hello Big World"), "hello-big-world");
    assert_eq!(initials("ada king lovelace"), "AKL");
    assert_eq!(first_word("  one two"), Some("one"));
}
