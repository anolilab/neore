import type { Io, StatusEnv } from "./checks";
import { readParts } from "./checks";
import type { Day, Part, PartId } from "./rules";
import { advance, dayOf, firstDay, newPart, PARTS, publicStatus } from "./rules";

interface PartRow {
    id: PartId;
    recent: string;
    since: number;
    state: Part["state"];
}

const loadParts = async (db: D1Database): Promise<Part[]> => {
    const { results } = await db.prepare("SELECT id, state, since, recent FROM part").all<PartRow>();

    return results.map((row) => {
        return { ...row, recent: JSON.parse(row.recent) as Part["recent"] };
    });
};

/** One minute: check, apply the rules, keep the result. */
export const tick = async (env: StatusEnv, now: number, io: Io): Promise<void> => {
    const { DB: db } = env;
    const minute = Math.floor(now / 60_000);
    const claim = await db
        .prepare("INSERT INTO run (id, minute) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET minute = excluded.minute WHERE excluded.minute > minute")
        .bind(minute)
        .run();

    if (claim.meta.changes === 0) {
        return;
    }

    const [readings, stored] = await Promise.all([readParts(env, io, now), loadParts(db)]);
    const parts = PARTS.map(({ id }) => advance(stored.find((part) => part.id === id) ?? newPart(id), readings[id], now));

    // `FROM run WHERE minute = ?`: a run that hung until the next one began keeps nothing, or it would put an older state over a newer one.
    await db.batch([
        ...parts.map((part) =>
            db
                .prepare("INSERT OR REPLACE INTO part (id, state, since, recent) SELECT ?, ?, ?, ? FROM run WHERE minute = ?")
                .bind(part.id, part.state, part.since, JSON.stringify(part.recent), minute),
        ),
        ...parts
            .filter(({ id, state }) => readings[id] !== undefined && state !== "unknown")
            .map(({ id, state }) =>
                db
                    .prepare(
                        `INSERT INTO part_day (day, part, checked, slow, down) SELECT ?, ?, 1, ?, ? FROM run WHERE minute = ?
                         ON CONFLICT (day, part) DO UPDATE SET checked = checked + 1, slow = slow + excluded.slow, down = down + excluded.down`,
                    )
                    .bind(dayOf(now), id, state === "slow" ? 1 : 0, state === "down" ? 1 : 0, minute),
            ),
        db.prepare("DELETE FROM part_day WHERE day < ?").bind(firstDay(now)),
    ]);
};

export const readStatus = async (db: D1Database, now: number): Promise<ReturnType<typeof publicStatus>> => {
    const [parts, days] = await Promise.all([
        loadParts(db),
        db.prepare("SELECT day, part, checked, slow, down FROM part_day WHERE day >= ? ORDER BY day").bind(firstDay(now)).all<Day>(),
    ]);

    return publicStatus(parts, days.results, now);
};
