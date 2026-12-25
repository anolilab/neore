use textkit::caesar::caesar;

#[test]
fn shifts() {
    assert_eq!(caesar("abc", -1), "zab");
    assert_eq!(caesar("abc", -27), "zab");
    assert_eq!(caesar("abc", 29), "def");
    assert_eq!(caesar("Hello, World", 3), "Khoor, Zruog");
    assert_eq!(caesar("Khoor, Zruog", -3), "Hello, World");
}
