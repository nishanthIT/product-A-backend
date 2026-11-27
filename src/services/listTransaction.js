import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage();
/** Existing list handlers share the receipt transaction without changing ordinary requests. */
export const withListTransaction = (transaction, work) => context.run(transaction, work);
export function listDatabase(client) {
  return new Proxy(client, {
    get(target, key) {
      const active = context.getStore();
      if (active && key === '$transaction') return async work => {
        if (typeof work !== 'function') throw new Error('Nested list transactions must use a callback');
        return work(listDatabase(active));
      };
      const db = active || target;
      const value = Reflect.get(db, key);
      return typeof value === 'function' ? value.bind(db) : value;
    },
  });
}
