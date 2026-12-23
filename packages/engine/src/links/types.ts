/**
 * Links between sources (crossrepo lane). A source's snapshot yields endpoints, each one side of a
 * possible link: a package it declares or imports, a route it serves or calls, a command it
 * registers or invokes, a name it reads. Resolution joins endpoints of different sources by key
 * and gives every link one evidence class, which the interface shows and never blurs:
 *
 * - `resolved`: one exact target by a rule that cannot match anything else. Only packages: the
 *   importer's own manifest asks for the package by a local specifier (`workspace:` between sources
 *   of one workspace, or a path that the sources' layout shows lands on the declarer), and exactly
 *   one source declares it. A registry range is never `resolved` (see `resolve.ts`).
 * - `matched`: exactly one string match on both sides by the kind's rule.
 * - `candidate`: several possible targets, or a match no rule can pin.
 *
 * Nothing predicted (by a model, an embedding, a similar name) is ever `resolved` or `matched`.
 */

export type LinkKind = 'package' | 'http' | 'interface' | 'name' | 'bridge';
export type Evidence = 'resolved' | 'matched' | 'candidate';

/** Which side of a link an endpoint is. `peer` endpoints (names, mirrored types) pair with each other. */
export type Role = 'provide' | 'use' | 'peer';

export interface Endpoint {
  kind: LinkKind;
  role: Role;
  /** The normalised key both sides share: `pkg:@scope/name`, `GET /api/{}`, `tauri:pick_repo`, `env:HOME`. */
  key: string;
  path: string;
  line: number;
  /** As written, for display: the specifier, the path template, the command name. At most 200 bytes. */
  text: string;
  /** http: the method when known. */
  method?: string;
  /** package use: the subpath after the package name (`/testing`), '' for the root. */
  subpath?: string;
  /** package use: the manifest folder the importing file belongs to ('' at the source root). */
  owner?: string;
  /** bridge provide: the command is registered (Tauri `generate_handler!`). */
  registered?: boolean;
  /** event names: the switch a `case` label belongs to (use), or `decl` for a name list (provide). */
  group?: string;
}

/** A package a source declares, from one of its manifests. */
export interface PackageDecl {
  /** `npm`, `go`, `cargo`, `pypi`. */
  manager: string;
  name: string;
  version: string | null;
  /** Folder of the manifest inside the source, '' at the root. */
  dir: string;
  manifest: string;
  line: number;
  /** Names it may be imported by (Cargo: dashes as underscores; Python: `import-names` or the normalised name). */
  importNames: string[];
  /** Dependencies the manifest declares: name to the range or specifier as written ('' when none). */
  deps: Map<string, string>;
  /** npm `exports` keys (`.`, `./testing`, `./*`), null when the manifest has none. */
  exports: string[] | null;
}

export interface SourceLinks {
  sourceId: string;
  commit: string;
  packages: PackageDecl[];
  endpoints: Endpoint[];
  /** True when extracted against a dirty live working-tree overlay rather than committed HEAD. */
  isWorkingTree?: boolean;
  /** Content fingerprint of the sanitized working-tree overlay when `isWorkingTree` is true. */
  overlayFingerprint?: string;
  stats: {
    files: number;
    lexed: number;
    endpoints: number;
    ms: number;
    partial: boolean;
    dropped: number;
    repeats?: number;
    cachedFiles?: number;
  };
}

export interface At {
  sourceId: string;
  commit: string;
  path: string;
  line: number;
}

export interface Link {
  kind: LinkKind;
  evidence: Evidence;
  key: string;
  from: At & { text: string };
  /** At most `MAX_TARGETS`; `targets` counts all. */
  to: (At & { text: string })[];
  targets: number;
  /** The rule that decided the class, as a short code: `manifest-dependency`, `unique-route`, `several-routes`, ... */
  rule: string;
}

export const MAX_TARGETS = 6;
export const MAX_KEY_BYTES = 200;
export const MAX_ENDPOINTS_PER_SOURCE = 20_000;
