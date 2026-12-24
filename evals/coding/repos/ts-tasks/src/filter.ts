import type { Task } from "./task.ts";

export const filterByTag = (tasks: Task[], tag: string): Task[] => tasks.filter((task) => task.tags.includes(tag));

export const filterDone = (tasks: Task[], done: boolean): Task[] => tasks.filter((task) => task.done === done);
