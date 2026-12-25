/** Run tasks with at most `limit` in flight; queued tasks start in arrival order. */
class Semaphore {
  private readonly waiting: Array<() => void> = [];
  private active = 0;

  constructor(private readonly limit: number) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            this.active--;
            this.waiting.shift()?.();
          });
      };
      if (this.active < this.limit) start();
      else this.waiting.push(start);
    });
  }
}

/** One semaphore per key (e.g. per host), all sharing the same limit. */
export class KeyedSemaphores {
  private readonly map = new Map<string, Semaphore>();

  constructor(private readonly limit: number) {}

  get(key: string): Semaphore {
    let semaphore = this.map.get(key);
    if (!semaphore) {
      semaphore = new Semaphore(this.limit);
      this.map.set(key, semaphore);
    }
    return semaphore;
  }
}
