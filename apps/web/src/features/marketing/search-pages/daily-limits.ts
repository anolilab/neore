/** What one person can do in a day, on the free plan and on a paid one. The backend sets it (`backend/lunora/lib/rate-limiter.ts`); a test compares the two. */
export const DAILY_LIMITS = {
    images: { free: 5, paid: 100 },
    messages: { free: 20, paid: 1000 },
    music: { free: 10, paid: 150 },
    taskRuns: { free: 10, paid: 200 },
    video: { free: 5, paid: 100 },
} as const;
