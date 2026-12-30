//! Whether the person, or the system for them, asked every program to save power: Low Power Mode on a Mac, the battery saver on
//! Windows. Linux has no one place that says it, so there it is never on.

#[cfg(target_os = "macos")]
pub fn is_on() -> bool {
    use std::ffi::{c_char, c_void};

    type Object = *mut c_void;

    #[link(name = "Foundation", kind = "framework")]
    extern "C" {}

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> Object;
        fn sel_registerName(name: *const c_char) -> Object;
        fn objc_msgSend();
    }

    // SAFETY: `+[NSProcessInfo processInfo]` returns an object that lives as long as the process, and `-isLowPowerModeEnabled`
    // (macOS 12) a BOOL, which is one byte; neither takes an argument. A message to nil answers 0, and the class is in Foundation.
    unsafe {
        let get: unsafe extern "C" fn(Object, Object) -> Object =
            std::mem::transmute(objc_msgSend as *const ());
        let ask: unsafe extern "C" fn(Object, Object) -> u8 =
            std::mem::transmute(objc_msgSend as *const ());
        let info = get(
            objc_getClass(c"NSProcessInfo".as_ptr()),
            sel_registerName(c"processInfo".as_ptr()),
        );

        ask(info, sel_registerName(c"isLowPowerModeEnabled".as_ptr())) != 0
    }
}

#[cfg(windows)]
pub fn is_on() -> bool {
    use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

    // SAFETY: a zeroed out-parameter of the right type.
    unsafe {
        let mut status: SYSTEM_POWER_STATUS = std::mem::zeroed();

        GetSystemPowerStatus(&mut status) != 0 && status.SystemStatusFlag == 1
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn is_on() -> bool {
    false
}

#[cfg(test)]
mod tests {
    /// Either answer is right: what counts is that the call is made as the system expects it.
    #[test]
    fn answers() {
        let first = super::is_on();

        assert_eq!(first, super::is_on());
    }
}
