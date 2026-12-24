use textkit::snap::{snap_down, snap_up};

#[test]
fn snaps_up() {
    assert_eq!(snap_up(13, 5), 15);
    assert_eq!(snap_up(15, 5), 15);
    assert_eq!(snap_up(-13, 5), -10);
    assert_eq!(snap_up(0, 5), 0);
}

#[test]
fn snaps_down() {
    assert_eq!(snap_down(13, 5), 10);
    assert_eq!(snap_down(15, 5), 15);
    assert_eq!(snap_down(-13, 5), -15);
    assert_eq!(snap_down(-15, 5), -15);
}
