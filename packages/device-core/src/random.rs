//! Random bytes from the operating system.

use std::io;

pub(crate) fn bytes<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0u8; N];

    #[cfg(unix)]
    io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut bytes)?;

    #[cfg(windows)]
    crate::winsys::fill_random(&mut bytes)?;

    Ok(bytes)
}

/// `N` random bytes as lower-case hex digits, two for each.
pub(crate) fn hex<const N: usize>() -> io::Result<String> {
    Ok(bytes::<N>()?
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}
