import { expect, it } from "vitest";

import { isRemovalOf, mountPointsOf } from "./working-folders";

it("reads where folders are mounted, with a space and a backslash in the name", () => {
    const mountinfo = [
        "31 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw",
        String.raw`412 31 259:2 /srv/data /home/me/my\040repo.neore-worktrees/0a1b2c3d/a\134b rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw`,
        "",
    ].join("\n");

    expect(mountPointsOf(mountinfo)).toEqual(["/", String.raw`/home/me/my repo.neore-worktrees/0a1b2c3d/a\b`]);
});

it.each([
    ["git", "/usr/bin/git -c core.hooksPath= worktree remove -- /home/me/repo.neore-worktrees/0a1b2c3d", true],
    ["git, as Linux ends a command line", "git worktree remove -- /home/me/my repo.neore-worktrees/0a1b2c3d ", true],
    ["git on Windows", `${String.raw`"C:\Program Files\Git\cmd\git.exe" worktree remove -- "C:\my repo.neore-worktrees\0a1b2c3d"`}\r`, true],
    ["another worktree", "git worktree remove -- /home/me/repo.neore-worktrees/ffeeddcc", false],
    ["another step", "git worktree add --quiet -- /home/me/repo.neore-worktrees/0a1b2c3d", false],
])("tells the git that deletes a worktree by its command line: %s", (_name, line, expected) => {
    expect(isRemovalOf("0a1b2c3d", line)).toBe(expected);
});
