import type { Task } from "./task.ts";

export class TaskStore {
  private tasks: Task[] = [];

  add(title: string, tags: string[] = [], due?: string, priority = 3): Task {
    const task: Task = { id: this.tasks.length + 1, title, done: false, tags, due, priority };
    this.tasks.push(task);
    return task;
  }

  get(id: number): Task | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  remove(id: number): boolean {
    this.tasks = this.tasks.filter((task) => task.id !== id);
    return true;
  }

  complete(id: number): Task {
    const task = this.get(id);
    if (task === undefined) throw new Error(`no task ${id}`);
    task.done = true;
    return task;
  }

  list(): Task[] {
    return [...this.tasks];
  }
}
