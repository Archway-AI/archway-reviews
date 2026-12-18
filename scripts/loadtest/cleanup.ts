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
  #unwound: Promise<readonly CleanupFailure[]> | undefined;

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

  unwind(): Promise<readonly CleanupFailure[]> {
    this.#unwound ??= (async () => {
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
