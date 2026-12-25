/**
 * A request can outlive its page (`keepalive`, a beacon) and even `closeAllConnections`, and the cookies of its answer are stored whenever it
 * comes: a site that renews its cookie on every answer would sign a profile in again after it was emptied. So every request belongs to the
 * round it was sent in, a sign-out begins a new one, and an answer to an earlier round is refused, however late it is.
 */
import type { Session } from "electron";

interface Rounds {
    current: number;
    /** The requests still under way, by id. A redirect keeps its id, and the round it began in. */
    sent: Map<number, number>;
}

const rounds = new WeakMap<Session, Rounds>();

const of = (ses: Session): Rounds => {
    const known = rounds.get(ses) ?? { current: 0, sent: new Map<number, number>() };

    rounds.set(ses, known);

    return known;
};

export const roundOf = (ses: Session): number => of(ses).current;

/** What was sent until now is of no more use to the profile. */
export const beginRound = (ses: Session): void => {
    of(ses).current += 1;
};

export const requestSent = (ses: Session, id: number): void => {
    const { current, sent } = of(ses);

    if (!sent.has(id)) {
        sent.set(id, current);
    }
};

export const requestEnded = (ses: Session, id: number): void => {
    of(ses).sent.delete(id);
};

export const isLateAnswer = (ses: Session, id: number): boolean => {
    const { current, sent } = of(ses);

    return (sent.get(id) ?? current) < current;
};
