export interface CleanupFailure {
  readonly resource: string;
  readonly message: string;
}

interface Step {
  readonly resource: string;
  run(): Promise<void>;
}

export class CleanupStack {
  readonly #steps: Step[] = [];
  readonly #pending = new Set<Promise<void>>();
  #unwound: Promise<readonly CleanupFailure[]> | undefined;

  get isUnwinding(): boolean {
    return this.#unwound !== undefined;
  }

  defer(resource: string, release: () => unknown): () => Promise<void> {
    if (this.#unwound) throw new Error(`Cleanup already ran. Refusing to track ${resource}.`);
    let released: Promise<void> | undefined;
    const step: Step = {
      resource,
      run: () =>
        (released ??= (async () => {
          await release();
        })()),
    };
    this.#steps.push(step);
    return () => {
      const index = this.#steps.indexOf(step);
      if (index !== -1) this.#steps.splice(index, 1);
      return step.run();
    };
  }

  async acquire<T>(
    resource: string,
    create: () => Promise<T>,
    release: (value: T) => unknown,
  ): Promise<T> {
    if (this.#unwound) throw new Error(`Cleanup already ran. Refusing to acquire ${resource}.`);
    const work = (async () => {
      const value = await create();
      const step: Step = {
        resource,
        run: async () => {
          await release(value);
        },
      };
      this.#steps.push(step);
      if (this.#unwound) {
        throw new Error(`Cleanup interrupted acquisition of ${resource}.`);
      }
      return value;
    })();
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.#pending.add(settled);
    try {
      return await work;
    } finally {
      this.#pending.delete(settled);
    }
  }

  unwind(): Promise<readonly CleanupFailure[]> {
    this.#unwound ??= (async () => {
      while (this.#pending.size > 0) {
        await Promise.all(this.#pending);
      }
      const failures: CleanupFailure[] = [];
      for (let step = this.#steps.pop(); step; step = this.#steps.pop()) {
        try {
          await step.run();
        } catch (error) {
          failures.push({
            resource: step.resource,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return failures;
    })();
    return this.#unwound;
  }
}
