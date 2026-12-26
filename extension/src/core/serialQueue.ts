// Serialize read-modify-write operations within one worker. A rejected call must
// still let the next call (especially a lock or clear) run.
export class SerialQueue {
  private tail = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  wrap<Args extends unknown[], Result>(work: (...args: Args) => Promise<Result>) {
    return (...args: Args) => this.run(() => work(...args));
  }
}
