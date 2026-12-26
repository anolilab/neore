import { expect, it } from "vitest";

import { mountPointsOf } from "./working-folders";

it("reads where folders are mounted, with a space and a backslash in the name", () => {
    const mountinfo = [
        "31 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw",
        String.raw`412 31 259:2 /srv/data /home/me/my\040repo.neore-worktrees/0a1b2c3d/a\134b rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw`,
        "",
    ].join("\n");

    expect(mountPointsOf(mountinfo)).toEqual(["/", String.raw`/home/me/my repo.neore-worktrees/0a1b2c3d/a\b`]);
});
