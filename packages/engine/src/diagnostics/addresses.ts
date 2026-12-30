/**
 * What input can do in an address, judged by the text of the expression that makes the address.
 *
 * `/users/${id}` stays on the site and `https://api.example.com/users/${id}` stays on that host,
 * whatever `id` is. Such a value is harmless for a redirect and for a request to another server, and
 * may still be dangerous elsewhere.
 */

const BEGINS_AROUND = /^(?:await\s+|\(\s*|String\(\s*|decodeURI(?:Component)?\(\s*|`\$\{\s*)/;
const VALUE =
  /^[A-Za-z_$][\w$]*(?:(?:\?\.|\.)[A-Za-z_$][\w$]*|(?:\?\.)?\[[^\]]*\])*(?:\(\s*(['"`])[^'"`]*\1\s*\))?/;
const STAYS = /^(?:\)|!(?!=)|\??\.(?:toString|trim)\(\))\s*/;
const GOES_ON = /^(?:$|\|\||\?\?|\+(?!\+)|[};,:]|as\b)/;

/**
 * The value that an address begins with: `next` of `next || '/'` and of `${next}?a=1`, and nothing for
 * `'/users/' + id` or for `safe(next)`. Only what an address begins with can lead to another site.
 */
export function leadingValue(expr: string): string | null {
  let rest = expr.trim();
  for (let m = BEGINS_AROUND.exec(rest); m; m = BEGINS_AROUND.exec(rest))
    rest = rest.slice(m[0].length);
  let value = VALUE.exec(rest)?.[0];
  if (!value) return null;
  rest = rest.slice(value.length);
  if (rest.startsWith('()')) {
    const itself = value.replace(/\??\.(?:toString|trim)$/, '');
    if (itself === value) return null;
    value = itself;
    rest = rest.slice(2);
  }
  rest = rest.trimStart();
  for (let m = STAYS.exec(rest); m; m = STAYS.exec(rest)) rest = rest.slice(m[0].length);
  // `next ? next : '/'` is the value itself. With another condition it was looked at.
  if (/^\?(?![?.])/.test(rest)) return leadingValue(rest.slice(1)) === value ? value : null;
  return GOES_ON.test(rest) ? value : null;
}

const FIXED_HOST = /^[`'"]https?:\/\/[^/`'"${}%?#\s]+[/?#]/;
/** A first part that is a name, and a `/` behind it: `${API}/users`, `API + '/users'`, `"%s/users", api`. */
const BEHIND_A_NAME = [
  /^`\$\{([^}]*)\}\/(?!\/)/,
  /^([\w.$]+)\s*\+\s*[`'"]\/(?!\/)/,
  /^["'](?:%[sv]|\{\})\/(?!\/)[^"']*["'](?:\.format\()?[,\s]*([^,)]+)/,
];
const PYTHON_FORMATTED = /^[rb]?f[rb]?["']\{([^}]*)\}\/(?!\/)/i;

/** The path of a request in Go, which begins with a `/`, right behind the host: `upstream + r.URL.Path`. */
const GO_PATH_BEHIND =
  /^(?:([\w.]+)|"https?:\/\/[^"/%]+")\s*\+\s*[\w.()]+\.URL\.(?:Path|EscapedPath\(\)|RequestURI\(\))(?!\[)/;

/** Whether an address names its host before anything that `isInput` says of a part of it. */
export function hostIsFixed(expr: string, isInput: (part: string) => boolean): boolean {
  const formatted = PYTHON_FORMATTED.exec(expr.trim());
  if (formatted?.[1]) return !isInput(formatted[1]);
  const text = expr
    .trim()
    .replace(/^&?(?:(?:fmt\.Sprintf|format!|String)\(\s*)+/, '')
    .replace(/^[frb]{1,2}(?=["'])/i, '');
  if (FIXED_HOST.test(text)) return true;
  const behind = GO_PATH_BEHIND.exec(text);
  if (behind) return behind[1] === undefined || !isInput(behind[1]);
  for (const pattern of BEHIND_A_NAME) {
    const first = pattern.exec(text)?.[1];
    if (first) return !isInput(first);
  }
  return false;
}

/** A condition that asks more of a value than whether it is there. */
export function looksAtAddress(cond: string): boolean {
  const rest = cond
    .replace(/\btypeof\s+[\w$.?]+\s*[!=]==?\s*['"]\w+['"]/g, '')
    .replace(/[!=]==?\s*(?:null|undefined|true|false|''|"")(?![\w$])/g, '');
  return /[!=]==?|\w\(/.test(rest);
}
