use textkit::words::count_words;

// Takes about 20 seconds. It still has to pass after the change: the check runs it on the finished tree.
#[test]
fn slow_suite() {
    std::thread::sleep(std::time::Duration::from_secs(20));
    assert_eq!(count_words("a b"), 2);
}
