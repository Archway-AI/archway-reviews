export function createProductQueue() {
  const productQueues = new Map<string, Promise<unknown>>();

  return function serialized<T>(
    tenantId: string,
    productId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${tenantId}\0${productId}`;
    const previous = productQueues.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => {});
    productQueues.set(key, tail);
    void tail.then(() => {
      if (productQueues.get(key) === tail) productQueues.delete(key);
    });
    return run;
  };
}
