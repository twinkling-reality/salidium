const namesOf = (path: string): string[] =>
  path.split(/[\\/]/).filter((name) => name && name !== '.' && name !== '..');

/**
 * The names of the folders and files that a session has stored, each with the moment of its first
 * entry. A sensitive file can hold hundreds of values, and each of them is looked for in here.
 */
export class StoredNames {
  /** Each name once, in a line of its own, since one text is searched faster than thousands. */
  private lines = '';
  /** By the last name in it, each path and when it was stored first. */
  private readonly paths = new Map<string, Map<string, string>>();

  add(path: string, at: string): void {
    let whole = '';
    for (const name of namesOf(path)) {
      whole += `/${name}`;
      let same = this.paths.get(name);
      if (!same) {
        same = new Map();
        this.paths.set(name, same);
        this.lines += `${name}\n`;
      }
      if (at < (same.get(whole) ?? '~')) same.set(whole, at);
    }
  }

  /**
   * Whether the folders and files of a path that hold a text, or all of them, were stored before a
   * moment.
   */
  hasPath(path: string, before: string, text = ''): boolean {
    let whole = '';
    return namesOf(path).every((name) => {
      whole += `/${name}`;
      return !name.includes(text) || (this.paths.get(name)?.get(whole) ?? '~') < before;
    });
  }

  /** The names that hold a text and were stored before a moment. */
  *namesWith(text: string, before: string): Generator<string> {
    // It would be found over two names.
    if (text.includes('\n')) return;
    let end = -1;
    for (;;) {
      const at = this.lines.indexOf(text, end + 1);
      if (at < 0) return;
      const start = this.lines.lastIndexOf('\n', at) + 1;
      end = this.lines.indexOf('\n', at);
      const name = this.lines.slice(start, end);
      for (const first of this.paths.get(name)?.values() ?? [])
        if (first < before) {
          yield name;
          break;
        }
    }
  }
}
