use textkit::stats::average_word_length;

#[test]
fn average_of_two_words() {
    assert_eq!(average_word_length("ab abcd"), 3.0);
}
