/** Where the app shows a task with its run history. Imports nothing: the web reads the address by it in a test (`apps/web/src/features/tasks/lib/tasks-search.test.ts`). */
export const taskLink = (taskId: string): string => `/tasks?task=${encodeURIComponent(taskId)}`;
