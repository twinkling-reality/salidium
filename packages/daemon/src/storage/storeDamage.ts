const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** What SQLite says about a file that is damaged or no store at all, or nothing for other errors. */
export function storeDamage(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('errcode' in error)) return undefined;
  const code = Number(error.errcode) & 0xff;
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB ? error.message : undefined;
}

/**
 * The same store, which tells of damage. Damage far inside the file shows only when something reads
 * or writes there, and any part of the daemon may be the one that does.
 */
export function tellDamage<T extends object>(store: T, tell: (damage: string) => void): T {
  const watched = new Map<unknown, unknown>();
  return new Proxy(store, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name, target);
      if (typeof member !== 'function') return member;
      const known = watched.get(member);
      if (known) return known;
      const method = (...args: unknown[]) => {
        try {
          return member.apply(target, args);
        } catch (error) {
          const damage = storeDamage(error);
          if (damage) tell(damage);
          throw error;
        }
      };
      watched.set(member, method);
      return method;
    },
  });
}
