import type { Task } from "./task.ts";

/** A task is overdue when its due date (YYYY-MM-DD) is before `today` and it is not done. */
export const isOverdue = (task: Task, today: string): boolean => task.due !== undefined && task.due <= today && !task.completed;
