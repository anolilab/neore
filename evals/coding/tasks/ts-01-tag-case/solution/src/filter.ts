import type { Task } from "./task.ts";

export const filterByTag = (tasks: Task[], tag: string): Task[] => {
  const wanted = tag.toLowerCase();
  return tasks.filter((task) => task.tags.some((candidate) => candidate.toLowerCase() === wanted));
};

export const filterDone = (tasks: Task[], done: boolean): Task[] => tasks.filter((task) => task.done === done);
