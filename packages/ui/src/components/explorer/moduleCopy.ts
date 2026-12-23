/**
 * Deterministic, verified module labeling and internal structure extraction.
 *
 * Derives clear titles, language tags, single-sentence system summaries, and real internal
 * folder/file breakdowns strictly from UnderstandingGraph facts (paths, topLanguage, edges).
 * Zero unverified claims, zero hardcoded repo names.
 */
import type {
  DualBoundLabelDto,
  GraphEdgeDto,
  GraphSubsystemDto,
} from '../../api/explorerClient.ts';

export interface InternalItem {
  readonly kind: 'dir' | 'file';
  readonly label: string;
  readonly pathPrefix: string;
  readonly fileCount?: number;
}

export interface ModuleCardCopy {
  readonly id: string;
  readonly identity: string;
  readonly humanTitle: string;
  readonly displayTitle: string;
  readonly badgePath: string | null;
  readonly langBadge: string;
  readonly summary: string;
  readonly items: readonly InternalItem[];
  readonly remainingFiles: number;
  readonly analog?: string;
}

const NOISE_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?|e2e|evals?|bench(?:marks?)?|scripts?|docs?|bin|demo|examples?|verify|fixtures?|\.github)(?:\/.*)?$|^\(root\)$/i;

const SKIP_FILE_RE =
  /(?:^|\/)(?:\.[^/]+|Cargo\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig\.json)(?:\/|$)/i;

export function isToolingSubsystem(sub: GraphSubsystemDto): boolean {
  if (NOISE_RE.test(sub.label)) return true;
  if (
    sub.metrics.fanIn === 0 &&
    sub.metrics.fanOut === 0 &&
    sub.fileCount <= 5 &&
    !sub.label.includes('/')
  ) {
    return true;
  }
  return false;
}

function normalizeLang(lang: string): { name: string; badge: string } | null {
  const l = (lang || '').toLowerCase();
  if (l === 'tsx' || l === 'ts' || l === 'typescript') return { name: 'TypeScript', badge: 'TS' };
  if (l === 'jsx' || l === 'js' || l === 'javascript') return { name: 'JavaScript', badge: 'JS' };
  if (l === 'rs' || l === 'rust') return { name: 'Rust', badge: 'RS' };
  if (l === 'm' || l === 'mm' || l === 'objc') return { name: 'Obj-C', badge: 'OBJ-C' };
  if (l === 'py' || l === 'python') return { name: 'Python', badge: 'PY' };
  if (l === 'go' || l === 'golang') return { name: 'Go', badge: 'GO' };
  if (l === 'java') return { name: 'Java', badge: 'JAVA' };
  if (l === 'rb' || l === 'ruby') return { name: 'Ruby', badge: 'RB' };
  if (l === 'swift') return { name: 'Swift', badge: 'SWIFT' };
  if (l === 'kt' || l === 'kotlin') return { name: 'Kotlin', badge: 'KT' };
  if (l === 'c' || l === 'cpp' || l === 'cc') return { name: 'C/C++', badge: 'C++' };
  return null;
}

function detectLanguage(sub: GraphSubsystemDto): { name: string; badge: string } {
  const fromTop = normalizeLang(sub.topLanguage);
  if (fromTop) return fromTop;
  const counts = new Map<string, { info: { name: string; badge: string }; n: number }>();
  for (const fp of sub.filePaths) {
    const ext = fp.split('.').pop()?.toLowerCase() ?? '';
    const info = normalizeLang(ext);
    if (!info) continue;
    const cur = counts.get(info.badge);
    if (cur) cur.n += 1;
    else counts.set(info.badge, { info, n: 1 });
  }
  let best: { name: string; badge: string } | null = null;
  let bestN = 0;
  for (const entry of counts.values()) {
    if (entry.n > bestN) {
      best = entry.info;
      bestN = entry.n;
    }
  }
  return best ?? { name: '', badge: '' };
}

export function formatEdgeKindShort(kinds: ReadonlySet<string>, weight: number): string {
  const hasHttp = kinds.has('http');
  const hasBridge = kinds.has('bridge');
  const hasInterface = kinds.has('interface');
  const hasPackage = kinds.has('package');
  if (hasHttp && hasBridge) return `${weight} HTTP & IPC`;
  if (hasHttp) return `${weight} HTTP`;
  if (hasBridge) return `${weight} IPC`;
  if (hasInterface) return `${weight} types`;
  if (hasPackage) return `${weight} pkg`;
  return `${weight} ${weight === 1 ? 'import' : 'imports'}`;
}

export function humanizePath(identity: string): string {
  if (identity === '(root)') return 'Repository root';
  const parts = identity.split('/').filter(Boolean);
  const trimmed = [...parts];
  if (trimmed.length > 1 && trimmed[trimmed.length - 1] === 'src') trimmed.pop();
  if (trimmed.length > 1 && trimmed[0] === 'packages') trimmed.shift();
  return trimmed
    .map((seg) => {
      const cleaned = seg.startsWith('src-') ? seg.slice(4) : seg;
      const lower = cleaned.toLowerCase();
      if (lower === 'ui') return 'UI';
      if (lower === 'cli') return 'CLI';
      if (lower === 'api') return 'API';
      return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).replace(/[-_]+/g, ' ');
    })
    .join(' / ');
}

function inferFriendlyTitle(sub: GraphSubsystemDto): string {
  const label = sub.label.toLowerCase();
  const role = sub.role.toLowerCase();
  const lang = (sub.topLanguage || '').toLowerCase();

  if (label.includes('tauri') || label.includes('electron')) return 'Desktop shell';
  if (label.includes('ios') || label.includes('android') || label.includes('native')) {
    return 'Native app';
  }
  if (
    role.includes('interactive ui') ||
    role.includes('view rendering') ||
    label.endsWith('/ui') ||
    label === 'ui' ||
    label === 'web' ||
    label.startsWith('apps/site') ||
    label.startsWith('apps/web') ||
    lang === 'tsx' ||
    lang === 'jsx'
  ) {
    return 'User interface';
  }
  if (label.includes('daemon')) return 'Local daemon';
  if (label.includes('service') || label.includes('server') || label.includes('backend')) {
    return 'Backend service';
  }
  if (label.includes('api') || label.includes('gateway')) return 'API layer';
  if (label.includes('cli')) return 'CLI';
  if (label.includes('core') || label.includes('engine')) return 'Core engine';
  if (
    label.includes('store') ||
    label.includes('db') ||
    label.includes('data') ||
    label.includes('storage')
  ) {
    return 'Data & storage';
  }
  if (
    label.includes('views') ||
    label.includes('shared') ||
    label.includes('common') ||
    label.includes('types')
  ) {
    return 'Shared contracts';
  }

  return humanizePath(sub.label);
}

/**
 * Extracts up to 3 real top sub-folders or entry files from `sub.filePaths` so each canvas
 * node shows meaningful internal architecture instead of generic placeholder text.
 */
function extractInternalStructure(sub: GraphSubsystemDto): {
  items: InternalItem[];
  remainingFiles: number;
} {
  const prefix = sub.label === '(root)' ? '' : `${sub.label}/`;
  const relEntries: { rel: string; full: string }[] = [];
  for (const fp of sub.filePaths) {
    if (SKIP_FILE_RE.test(fp)) continue;
    const rel = prefix && fp.startsWith(prefix) ? fp.slice(prefix.length) : fp;
    if (!rel) continue;
    relEntries.push({ rel, full: fp });
  }

  if (relEntries.length === 0) {
    return { items: [], remainingFiles: 0 };
  }

  // Group by first segment; if a single wrapper directory like `src/` holds most entries, unwrap once
  let activePrefix = prefix;
  let working = relEntries;
  for (let unwrap = 0; unwrap < 1; unwrap++) {
    const dirCounts = new Map<string, number>();
    for (const e of working) {
      const slash = e.rel.indexOf('/');
      if (slash > 0) {
        const dir = e.rel.slice(0, slash);
        dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
      }
    }
    const sortedEntry = [...dirCounts.entries()].sort((a, b) => b[1] - a[1]);
    const topEntry = sortedEntry[0];
    if (topEntry) {
      const [topDir, topCount] = topEntry;
      const isWrapperDir = topDir === 'src' || topDir === 'lib' || topDir === 'app';
      const dominantRatio = working.length > 0 ? topCount / working.length : 0;
      if (
        (dirCounts.size === 1 && dominantRatio >= 0.6) ||
        (isWrapperDir && dominantRatio >= 0.8)
      ) {
        activePrefix = `${activePrefix}${topDir}/`;
        working = working
          .filter((e) => e.rel.startsWith(`${topDir}/`))
          .map((e) => ({ rel: e.rel.slice(topDir.length + 1), full: e.full }));
      }
    }
  }

  const dirs = new Map<string, number>();
  const rootFiles: { rel: string; full: string }[] = [];
  for (const e of working) {
    const slash = e.rel.indexOf('/');
    if (slash > 0) {
      const dir = e.rel.slice(0, slash);
      dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
    } else {
      rootFiles.push(e);
    }
  }

  const sortedDirs = [...dirs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  // Prefer real subfolders when there are 2+ meaningful directories; otherwise show key files
  if (sortedDirs.length >= 2) {
    const topDirs = sortedDirs.slice(0, 3);
    const covered = topDirs.reduce((sum, [, n]) => sum + n, 0);
    const items: InternalItem[] = topDirs.map(([dir, count]) => ({
      kind: 'dir',
      label: `${dir}/`,
      pathPrefix: `${activePrefix}${dir}/`,
      fileCount: count,
    }));
    const remainingFiles = Math.max(0, sub.fileCount - covered);
    return { items, remainingFiles };
  }

  // Flat directory (or single nested folder): surface the top 3 real source files
  const priorityScore = (name: string): number => {
    const lower = name.toLowerCase();
    if (/^(?:index|main|app|lib|server|mod)\./.test(lower)) return 0;
    if (/\.(?:ts|tsx|rs|py|go|swift|java|m|mm)$/.test(lower)) return 1;
    return 2;
  };
  const candidateFiles =
    rootFiles.length >= 2
      ? rootFiles
      : working.map((e) => ({ rel: e.rel.split('/').pop() ?? e.rel, full: e.full }));
  const uniqueFiles: { rel: string; full: string }[] = [];
  const seen = new Set<string>();
  for (const f of candidateFiles) {
    if (seen.has(f.full)) continue;
    seen.add(f.full);
    uniqueFiles.push(f);
  }
  uniqueFiles.sort(
    (a, b) => priorityScore(a.rel) - priorityScore(b.rel) || a.rel.localeCompare(b.rel),
  );
  const topFiles = uniqueFiles.slice(0, 3);
  const items: InternalItem[] = topFiles.map((f) => ({
    kind: 'file',
    label: f.rel,
    pathPrefix: f.full,
  }));
  const remainingFiles = Math.max(0, sub.fileCount - topFiles.length);
  return { items, remainingFiles };
}

function joinHumanList(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

export function buildModuleCopyMap(
  subs: readonly GraphSubsystemDto[],
  edges: readonly GraphEdgeDto[],
  projectedByNode: ReadonlyMap<string, DualBoundLabelDto>,
  framing: 'plain' | 'code' | 'tech',
): Map<string, ModuleCardCopy> {
  const subById = new Map(subs.map((s) => [s.id, s]));

  const proposed = new Map<string, string>();
  const titleCounts = new Map<string, number>();
  for (const sub of subs) {
    const guess = inferFriendlyTitle(sub);
    proposed.set(sub.id, guess);
    titleCounts.set(guess, (titleCounts.get(guess) ?? 0) + 1);
  }

  const humanTitleById = new Map<string, string>();
  for (const sub of subs) {
    const guess = proposed.get(sub.id) ?? inferFriendlyTitle(sub);
    const isDup = (titleCounts.get(guess) ?? 0) > 1;
    humanTitleById.set(sub.id, isDup ? humanizePath(sub.label) : guess);
  }

  const outBySub = new Map<string, Map<string, { kinds: Set<string>; weight: number }>>();
  const inBySub = new Map<string, Map<string, { kinds: Set<string>; weight: number }>>();
  for (const e of edges) {
    if (e.from === e.to || !subById.has(e.from) || !subById.has(e.to)) continue;
    let outMap = outBySub.get(e.from);
    if (!outMap) {
      outMap = new Map();
      outBySub.set(e.from, outMap);
    }
    const oe = outMap.get(e.to) ?? { kinds: new Set<string>(), weight: 0 };
    oe.weight += Math.max(1, e.weight);
    oe.kinds.add(e.kind);
    outMap.set(e.to, oe);

    let inMap = inBySub.get(e.to);
    if (!inMap) {
      inMap = new Map();
      inBySub.set(e.to, inMap);
    }
    const ie = inMap.get(e.from) ?? { kinds: new Set<string>(), weight: 0 };
    ie.weight += Math.max(1, e.weight);
    ie.kinds.add(e.kind);
    inMap.set(e.from, ie);
  }

  const result = new Map<string, ModuleCardCopy>();
  for (const sub of subs) {
    const proj = projectedByNode.get(sub.id);
    const identity = proj?.engineeringIdentity ?? sub.label;
    const humanTitle = humanTitleById.get(sub.id) ?? humanizePath(identity);
    const langInfo = detectLanguage(sub);
    const { items, remainingFiles } = extractInternalStructure(sub);

    const refName = (id: string): string =>
      framing === 'code'
        ? (subById.get(id)?.label ?? id)
        : (humanTitleById.get(id) ?? subById.get(id)?.label ?? id);

    const outs = [...(outBySub.get(sub.id)?.entries() ?? [])].sort(
      (a, b) => b[1].weight - a[1].weight,
    );
    const ins = [...(inBySub.get(sub.id)?.entries() ?? [])].sort(
      (a, b) => b[1].weight - a[1].weight,
    );

    const firstIn = ins[0];
    const firstOut = outs[0];
    let summary: string;
    if (outs.length > 0 && ins.length === 0) {
      summary = `${langInfo.name ? `${langInfo.name} · ` : ''}Talks to ${joinHumanList(outs.slice(0, 2).map(([id]) => refName(id)))}.`;
    } else if (ins.length > 0 && outs.length === 0) {
      summary = `${langInfo.name ? `${langInfo.name} · ` : ''}Called by ${joinHumanList(ins.slice(0, 2).map(([id]) => refName(id)))}.`;
    } else if (firstIn && firstOut) {
      summary = `${langInfo.name ? `${langInfo.name} · ` : ''}Bridges ${refName(firstIn[0])} and ${refName(firstOut[0])}.`;
    } else {
      summary = langInfo.name
        ? `${langInfo.name} · ${sub.fileCount} files`
        : `${sub.fileCount} files`;
    }

    const usePlainTitle =
      framing === 'plain' && humanTitle.toLowerCase() !== identity.toLowerCase();
    const displayTitle = usePlainTitle ? humanTitle : identity;
    const badgePath = usePlainTitle ? identity : null;

    result.set(sub.id, {
      id: sub.id,
      identity,
      humanTitle,
      displayTitle,
      badgePath,
      langBadge: langInfo.badge,
      summary,
      items,
      remainingFiles,
      ...(proj?.analog ? { analog: proj.analog } : {}),
    });
  }

  return result;
}

export function buildSheetHeadline(
  subs: readonly GraphSubsystemDto[],
  edges: readonly GraphEdgeDto[],
  copyMap: ReadonlyMap<string, ModuleCardCopy>,
  framing: 'plain' | 'code' | 'tech',
): string {
  const subById = new Map(subs.map((s) => [s.id, s]));
  const nameOf = (id: string): string => {
    const copy = copyMap.get(id);
    if (!copy) return subById.get(id)?.label ?? id;
    return framing === 'code' ? copy.identity : copy.humanTitle;
  };

  const pairWeights = new Map<string, { from: string; to: string; weight: number }>();
  for (const e of edges) {
    if (e.from === e.to || !subById.has(e.from) || !subById.has(e.to)) continue;
    const k = `${e.from}->${e.to}`;
    const cur = pairWeights.get(k);
    if (cur) cur.weight += Math.max(1, e.weight);
    else pairWeights.set(k, { from: e.from, to: e.to, weight: Math.max(1, e.weight) });
  }

  const sortedPairs = [...pairWeights.values()].sort((a, b) => b.weight - a.weight);
  const topPair = sortedPairs[0];
  if (!topPair) {
    const firstSub = subs[0];
    return subs.length === 1 && firstSub
      ? `One main module (${nameOf(firstSub.id)}) organizes this repository.`
      : `${subs.length} independent modules organize this repository.`;
  }

  const primaryFrom = topPair.from;
  const targetsFromPrimary = sortedPairs
    .filter((p) => p.from === primaryFrom)
    .slice(0, 2)
    .map((p) => nameOf(p.to));

  if (targetsFromPrimary.length >= 2) {
    return `${nameOf(primaryFrom)} connects to ${targetsFromPrimary[0]} and ${targetsFromPrimary[1]}.`;
  }
  if (targetsFromPrimary.length === 1) {
    return `${nameOf(primaryFrom)} drives requests into ${targetsFromPrimary[0]}.`;
  }
  return `${subs.length} core modules across this repository.`;
}
