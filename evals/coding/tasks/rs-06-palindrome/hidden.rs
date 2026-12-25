use textkit::words::is_palindrome;

#[test]
fn palindromes() {
    assert!(is_palindrome("A man, a plan, a canal: Panama"));
    assert!(is_palindrome(""));
    assert!(!is_palindrome("hello"));
}
