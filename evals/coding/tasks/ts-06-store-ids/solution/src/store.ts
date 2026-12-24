import type { Task } from "./task.ts";

export class TaskStore {
  private tasks: Task[] = [];
  private nextId = 1;

  add(title: string, tags: string[] = [], due?: string): Task {
    const task: Task = { id: this.nextId++, title, done: false, tags, due };
    this.tasks.push(task);
    return task;
  }

  get(id: number): Task | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  remove(id: number): boolean {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((task) => task.id !== id);
    return this.tasks.length < before;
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
