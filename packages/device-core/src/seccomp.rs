//! The seccomp program of the Linux sandbox as plain data: which sockets a confined command may make. Built the same on
//! every platform, so its verdicts are tested wherever the tests run; `sandbox.rs` hands it to the kernel.
//!
//! `io_uring_setup` is always refused, because `IORING_OP_SOCKET` makes a socket without the system call. A process of
//! another architecture (32-bit code with its `socketcall`, x32) numbers its calls differently, so it is ended
//! rather than misread.

#![cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]

/// The processors whose system call numbers are known here. Any other has no filter, and the caller refuses the command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Arch {
    Aarch64,
    X86_64,
}

impl Arch {
    /// This build's. An argument is read as its low 32-bit word, which comes first only on little endian.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn current() -> Option<Arch> {
        if cfg!(not(target_endian = "little")) {
            None
        } else if cfg!(target_arch = "x86_64") {
            Some(Arch::X86_64)
        } else if cfg!(target_arch = "aarch64") {
            Some(Arch::Aarch64)
        } else {
            None
        }
    }

    /// The value the kernel reports for a native call (`AUDIT_ARCH_*`).
    fn audit(self) -> u32 {
        match self {
            Arch::Aarch64 => 0xC000_00B7,
            Arch::X86_64 => 0xC000_003E,
        }
    }

    pub fn socket(self) -> u32 {
        match self {
            Arch::Aarch64 => 198,
            Arch::X86_64 => 41,
        }
    }

    pub fn socketpair(self) -> u32 {
        match self {
            Arch::Aarch64 => 199,
            Arch::X86_64 => 53,
        }
    }
}

pub const IO_URING_SETUP: u32 = 425;

/// x32 calls report the x86_64 architecture with this bit in the number.
const X32_SYSCALL_BIT: u32 = 0x4000_0000;

pub const AF_UNIX: u32 = 1;
pub const AF_INET: u32 = 2;
pub const AF_INET6: u32 = 10;
pub const AF_NETLINK: u32 = 16;

const SOCK_STREAM: u32 = 1;
const SOCK_SEQPACKET: u32 = 5;
/// The type without its `SOCK_CLOEXEC` and `SOCK_NONBLOCK` flags.
const SOCK_TYPE_MASK: u32 = 0xf;

/// Which sockets a command may make.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sockets {
    /// Local ones only: `AF_UNIX` and `AF_NETLINK`.
    Local,
    /// The internet's, and no local service: `AF_INET`, `AF_INET6` and `AF_NETLINK`.
    Internet,
    /// Neither: `AF_NETLINK` alone, which ends in the kernel.
    Kernel,
}

impl Sockets {
    fn families(self) -> &'static [u32] {
        match self {
            Sockets::Local => &[AF_UNIX, AF_NETLINK],
            Sockets::Internet => &[AF_INET, AF_INET6, AF_NETLINK],
            Sockets::Kernel => &[AF_NETLINK],
        }
    }
}

// The classic BPF opcodes used (`linux/bpf_common.h`).
const LD_W_ABS: u16 = 0x20;
const ALU_AND_K: u16 = 0x54;
const JMP_JEQ_K: u16 = 0x15;
const JMP_JGE_K: u16 = 0x35;
const RET_K: u16 = 0x06;

// `struct seccomp_data`: `nr`, `arch`, the instruction pointer, then the 64-bit arguments.
const OFFSET_NR: u32 = 0;
const OFFSET_ARCH: u32 = 4;
const OFFSET_ARG0: u32 = 16;
const OFFSET_ARG1: u32 = 24;

pub const RET_ALLOW: u32 = 0x7fff_0000;
/// Fails with `EPERM`.
pub const RET_DENY: u32 = 0x0005_0000 | 1;
pub const RET_KILL: u32 = 0x8000_0000;

/// `struct sock_filter`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Instruction {
    pub code: u16,
    pub jt: u8,
    pub jf: u8,
    pub k: u32,
}

/// Where an instruction goes next.
#[derive(Clone, Copy)]
enum To {
    Next,
    /// Over this many instructions.
    Skip(usize),
    Allow,
    Deny,
    Kill,
}

fn statement(code: u16, k: u32) -> (u16, u32, To, To) {
    (code, k, To::Next, To::Next)
}

/// Allows the call when what was loaded is one of `values`, else refuses it.
fn allow_only(steps: &mut Vec<(u16, u32, To, To)>, values: &[u32]) {
    for (index, value) in values.iter().enumerate() {
        let otherwise = if index + 1 == values.len() {
            To::Deny
        } else {
            To::Next
        };

        steps.push((JMP_JEQ_K, *value, To::Allow, otherwise));
    }
}

/// The program for `sockets` on `arch`. Every call it does not name is allowed.
pub fn program(arch: Arch, sockets: Sockets) -> Vec<Instruction> {
    let mut steps = vec![
        statement(LD_W_ABS, OFFSET_ARCH),
        (JMP_JEQ_K, arch.audit(), To::Next, To::Kill),
        statement(LD_W_ABS, OFFSET_NR),
    ];

    if arch == Arch::X86_64 {
        steps.push((JMP_JGE_K, X32_SYSCALL_BIT, To::Kill, To::Next));
    }

    steps.push((JMP_JEQ_K, IO_URING_SETUP, To::Deny, To::Next));

    // `socketpair` gives a command two ends of its own, which programs use to talk to their children. But a datagram end
    // can be pointed at another address later (and `SOCK_RAW` is a datagram here), so where local services are off limits
    // only the connected kinds are left.
    if sockets != Sockets::Local {
        let mut pair = vec![
            statement(LD_W_ABS, OFFSET_ARG1),
            statement(ALU_AND_K, SOCK_TYPE_MASK),
        ];

        allow_only(&mut pair, &[SOCK_STREAM, SOCK_SEQPACKET]);
        steps.push((JMP_JEQ_K, arch.socketpair(), To::Next, To::Skip(pair.len())));
        steps.append(&mut pair);
    }

    steps.push((JMP_JEQ_K, arch.socket(), To::Next, To::Allow));
    steps.push(statement(LD_W_ABS, OFFSET_ARG0));
    allow_only(&mut steps, sockets.families());

    let allow = steps.len();
    let distance = |from: usize, to: To| -> u8 {
        let index = match to {
            To::Next => from + 1,
            To::Skip(count) => from + 1 + count,
            To::Allow => allow,
            To::Deny => allow + 1,
            To::Kill => allow + 2,
        };

        u8::try_from(index - from - 1).expect("filter jumps stay short")
    };

    steps
        .iter()
        .enumerate()
        .map(|(from, &(code, k, yes, no))| Instruction {
            code,
            jt: distance(from, yes),
            jf: distance(from, no),
            k,
        })
        .chain([RET_ALLOW, RET_DENY, RET_KILL].map(|k| Instruction {
            code: RET_K,
            jt: 0,
            jf: 0,
            k,
        }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ARCHES: [Arch; 2] = [Arch::Aarch64, Arch::X86_64];
    const SOCK_DGRAM: u32 = 2;
    const SOCK_RAW: u32 = 3;
    const FLAGS: u32 = 0o2_000_000 | 0o4_000;
    /// 32-bit x86, where `socket` is `socketcall` (102) or 359.
    const AUDIT_ARCH_I386: u32 = 0x4000_0003;
    const AUDIT_ARCH_ARM: u32 = 0x4000_0028;

    /// What the kernel would do with one call: the five opcodes the program is made of, run over `seccomp_data`.
    fn verdict(program: &[Instruction], audit: u32, nr: u32, args: [u64; 2]) -> u32 {
        let word = |offset: u32| match offset {
            OFFSET_NR => nr,
            OFFSET_ARCH => audit,
            OFFSET_ARG0 => args[0] as u32,
            OFFSET_ARG1 => args[1] as u32,
            other => panic!("reads offset {other}"),
        };
        let (mut accumulator, mut at) = (0, 0);

        loop {
            let Instruction { code, jt, jf, k } = program[at];
            let jump = |yes: bool| usize::from(if yes { jt } else { jf });

            at += 1;

            match code {
                LD_W_ABS => accumulator = word(k),
                ALU_AND_K => accumulator &= k,
                JMP_JEQ_K => at += jump(accumulator == k),
                JMP_JGE_K => at += jump(accumulator >= k),
                RET_K => return k,
                other => panic!("opcode {other:#x}"),
            }
        }
    }

    fn native(arch: Arch, sockets: Sockets, nr: u32, args: [u32; 2]) -> u32 {
        // The upper half of an argument is not part of an `int`: the kernel ignores it, and so must the program.
        verdict(
            &program(arch, sockets),
            arch.audit(),
            nr,
            args.map(|arg| u64::from(arg) | 0xdead_beef_0000_0000),
        )
    }

    #[test]
    fn each_choice_opens_its_families_and_no_other() {
        for arch in ARCHES {
            for (sockets, open) in [
                (Sockets::Local, &[AF_UNIX, AF_NETLINK][..]),
                (Sockets::Internet, &[AF_INET, AF_INET6, AF_NETLINK]),
                (Sockets::Kernel, &[AF_NETLINK]),
            ] {
                for family in 0..64 {
                    let expected = if open.contains(&family) {
                        RET_ALLOW
                    } else {
                        RET_DENY
                    };

                    assert_eq!(
                        native(arch, sockets, arch.socket(), [family, SOCK_STREAM]),
                        expected,
                        "{arch:?} {sockets:?} family {family}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_pair_of_its_own_stays_connected_where_local_services_are_off_limits() {
        for arch in ARCHES {
            for sockets in [Sockets::Internet, Sockets::Kernel] {
                for (kind, expected) in [
                    (SOCK_STREAM, RET_ALLOW),
                    (SOCK_STREAM | FLAGS, RET_ALLOW),
                    (SOCK_SEQPACKET, RET_ALLOW),
                    (SOCK_DGRAM, RET_DENY),
                    (SOCK_DGRAM | FLAGS, RET_DENY),
                    (SOCK_RAW, RET_DENY),
                ] {
                    assert_eq!(
                        native(arch, sockets, arch.socketpair(), [AF_UNIX, kind]),
                        expected,
                        "{arch:?} {sockets:?} type {kind:#x}"
                    );
                }
            }

            // Nothing is asked of a pair where Unix sockets are open anyway.
            assert_eq!(
                native(
                    arch,
                    Sockets::Local,
                    arch.socketpair(),
                    [AF_UNIX, SOCK_DGRAM]
                ),
                RET_ALLOW
            );
        }
    }

    #[test]
    fn the_ways_around_the_call_are_closed_and_everything_else_is_open() {
        for arch in ARCHES {
            for sockets in [Sockets::Local, Sockets::Internet, Sockets::Kernel] {
                let filter = program(arch, sockets);

                assert_eq!(
                    native(arch, sockets, IO_URING_SETUP, [0, 0]),
                    RET_DENY,
                    "{arch:?} {sockets:?}"
                );

                // Another architecture's numbers, whatever the call: `socketcall` and `socket` of 32-bit x86 among them.
                for (audit, nr) in [
                    (AUDIT_ARCH_I386, 102),
                    (AUDIT_ARCH_I386, 359),
                    (AUDIT_ARCH_ARM, 281),
                    (AUDIT_ARCH_ARM, 1),
                ] {
                    assert_eq!(verdict(&filter, audit, nr, [2, 1]), RET_KILL);
                }

                // `read`, `write`, `connect` of a socket it was let make, and the like.
                for nr in (0..470)
                    .filter(|nr| ![arch.socket(), arch.socketpair(), IO_URING_SETUP].contains(nr))
                {
                    assert_eq!(
                        native(arch, sockets, nr, [AF_UNIX, SOCK_DGRAM]),
                        RET_ALLOW,
                        "{arch:?} {sockets:?} call {nr}"
                    );
                }
            }
        }

        // x32 shares the audit value with x86_64 and marks the number instead.
        for nr in [0, 41, 53, 0x3fff_ffff] {
            assert_eq!(
                native(
                    Arch::X86_64,
                    Sockets::Internet,
                    X32_SYSCALL_BIT | nr,
                    [2, 1]
                ),
                RET_KILL
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_numbers_are_the_systems_own() {
        let Some(arch) = Arch::current() else {
            return;
        };

        assert_eq!(i64::from(arch.socket()), libc::SYS_socket);
        assert_eq!(i64::from(arch.socketpair()), libc::SYS_socketpair);
        assert_eq!(i64::from(IO_URING_SETUP), libc::SYS_io_uring_setup);
        assert_eq!(
            [AF_UNIX, AF_INET, AF_INET6, AF_NETLINK],
            [
                libc::AF_UNIX,
                libc::AF_INET,
                libc::AF_INET6,
                libc::AF_NETLINK
            ]
            .map(|family| family as u32)
        );
        assert_eq!(RET_ALLOW, libc::SECCOMP_RET_ALLOW);
        assert_eq!(RET_DENY, libc::SECCOMP_RET_ERRNO | libc::EPERM as u32);
        assert_eq!(RET_KILL, libc::SECCOMP_RET_KILL_PROCESS);
        assert_eq!(FLAGS, (libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK) as u32);
    }
}
