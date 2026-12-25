/// The nearest multiple of `step` at or above `x`.
pub fn snap_up(x: i64, step: i64) -> i64 {
    -((-x).div_euclid(step)) * step
}

/// The nearest multiple of `step` at or below `x`.
pub fn snap_down(x: i64, step: i64) -> i64 {
    x.div_euclid(step) * step
}
