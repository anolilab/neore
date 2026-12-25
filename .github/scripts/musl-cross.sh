#!/usr/bin/env bash
# Gives cargo a C compiler for the Linux musl targets of `neore-host`. The host links `aws-lc-sys` (rustls' crypto, a C
# library built with `cc`) once it is built with `--features agent`, and the runner has no musl cross compiler: `musl-tools`
# only targets the runner's own architecture. Zig's `cc` carries the musl headers for both, so one pinned install
# serves both targets. The linking stays with rustc (rust-lld for aarch64, as before).
#
#   .github/scripts/musl-cross.sh          # then run cargo with the variables it appended to $GITHUB_ENV
#
# Outside a workflow, `GITHUB_ENV=/path/to/file` names the file the variables are appended to (source it to use them).
set -euo pipefail

: "${GITHUB_ENV:?GITHUB_ENV names the file the compiler variables are appended to}"

ZIG_VERSION="0.17.1"
dir="${RUNNER_TEMP:-/tmp}/zig-cross"

python3 -m pip install --quiet --user "ziglang==${ZIG_VERSION}"
mkdir -p "$dir"

python="$(command -v python3)"

# One wrapper per tool and target: a compiler is one word to cargo, and a command with arguments is not.
for arch in x86_64 aarch64; do
    triple="${arch}-linux-musl"
    underscored="${arch}_unknown_linux_musl"

    # cc-rs adds `--target=<arch>-unknown-linux-musl`, a spelling zig does not parse: the wrapper names the target itself.
    # Zig turns the undefined-behaviour sanitizer on by default, and its runtime is not in the link.
    cat >"$dir/cc-${arch}" <<WRAPPER
#!/bin/sh
for argument; do
    shift
    case "\$argument" in --target=*) ;; *) set -- "\$@" "\$argument" ;; esac
done
exec $python -m ziglang cc -target $triple -fno-sanitize=undefined "\$@"
WRAPPER
    printf '#!/bin/sh\nexec %s -m ziglang ar "$@"\n' "$python" >"$dir/ar-${arch}"
    chmod +x "$dir/cc-${arch}" "$dir/ar-${arch}"

    {
        echo "CC_${underscored}=$dir/cc-${arch}"
        echo "AR_${underscored}=$dir/ar-${arch}"
    } >>"$GITHUB_ENV"
done

echo "zig ${ZIG_VERSION} is the C compiler for the musl targets (${dir})"
