import type { Task } from "./task.ts";

export const filterByTag = (tasks: Task[], tag: string): Task[] => tasks.filter((task) => task.tags.includes(tag));

export const filterCompleted = (tasks: Task[], completed: boolean): Task[] => tasks.filter((task) => task.completed === completed);
