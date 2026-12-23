/**
 * The precise TypeScript and JavaScript backend: declarations and call sites with their targets
 * resolved by the TypeScript 7 checker, for any snapshot at any commit.
 *
 * Orchestrates the modular analysis passes:
 * - `extract-types.ts`: schema, analyzer fingerprint, and fact types
 * - `extract-ast.ts`: pure AST predicates and constant computed-key evaluation
 * - `extract-state.ts`: shared pass accumulators and snapshot module resolution
 * - `extract-header.ts`: Stage 1 header walk, barrel closure, and class risk propagation
 * - `extract-collect.ts`: Stage 2 per-file AST work collection
 * - `extract-resolve-flow.ts` / `extract-resolve-inst.ts` / `extract-resolve-work.ts`: Stage 3 compiler resolution
 * - `extract-finalize.ts`: Stage 4 closure and final PreciseFacts assembly
 */
import type { SourceFile } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import { oneLine } from './extract-ast.ts';
import { collectWork } from './extract-collect.ts';
import { finalizePreciseFacts } from './extract-finalize.ts';
import { closeScriptBarrels, walkHeader } from './extract-header.ts';
import { resolveProjectWorks } from './extract-resolve-work.ts';
import { createExtractState } from './extract-state.ts';
import {
  ANALYZER,
  type AnyNode,
  type ExtractOptions,
  type FileWork,
  type HashedReader,
  type Node,
  PRECISE_SCHEMA,
  type PreciseCall,
  type PreciseDecl,
  type PreciseDeclKind,
  type PreciseFacts,
  type PreciseHow,
  type PreciseNameUse,
  type PreciseTypeOpen,
  type PreciseUse,
  type PreciseValueRef,
} from './extract-types.ts';
import { planProjects } from './projects.ts';
import { snapshotFs, VROOT } from './vfs.ts';

export {
  ANALYZER,
  type ExtractOptions,
  type HashedReader,
  type Node,
  oneLine,
  PRECISE_SCHEMA,
  type PreciseCall,
  type PreciseDecl,
  type PreciseDeclKind,
  type PreciseFacts,
  type PreciseHow,
  type PreciseNameUse,
  type PreciseTypeOpen,
  type PreciseUse,
  type PreciseValueRef,
};

export function extractPrecise(snapshot: HashedReader, options: ExtractOptions): PreciseFacts {
  const plan = planProjects(snapshot, {
    maxFiles: options.maxFiles,
    workspacePackages: options.workspacePackages,
  });
  const extra = new Map(plan.projects.map((p) => [p.config, p.text]));
  const vfs = snapshotFs(snapshot, {
    extra,
    libDir: options.libDir,
    maxReadBytes: options.maxReadBytes,
  });
  const state = createExtractState(snapshot, plan, vfs, options);
  state.lap('plan');

  const api = new API({ cwd: VROOT, fs: vfs.fs });
  try {
    if (plan.projects.length <= 1) {
      const snap = api.updateSnapshot({ openProjects: plan.projects.map((p) => p.config) });
      state.lap('open');
      const liveFiles: { path: string; project: AnyNode }[] = [];
      const seen = new Set<string>();
      for (const planned of plan.projects) {
        const project = snap.getProject(planned.config);
        if (!project) {
          state.parseFailures += planned.files.length;
          continue;
        }
        for (const path of planned.files) {
          if (seen.has(path)) continue;
          const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
          if (!sf) {
            state.parseFailures++;
            continue;
          }
          seen.add(path);
          state.analysed.push({ path, sha256: state.shaOf.get(path) ?? '' });
          state.fileByCanon.set(String((sf as AnyNode).path), path);
          walkHeader(state, path, sf as AnyNode);
          liveFiles.push({ path, project });
          if ((seen.size & 15) === 0) api.clearSourceFileCache?.();
        }
      }
      api.clearSourceFileCache?.();
      (globalThis as { gc?: () => void }).gc?.();
      for (const s of state.importSpecs)
        if (state.namespaceExports.has(s.imported)) state.moduleNames.add(s.local);
      closeScriptBarrels(state);
      state.lap('walk');
      const buildPartialAlready =
        state.scriptFiles.unanalysed + state.stringCode > 0 ||
        plan.leftOut > 0 ||
        state.parseFailures > 0;
      function* singleProjectWorks(): Generator<{
        work: FileWork;
        checker: AnyNode;
        program?: AnyNode;
      }> {
        let count = 0;
        for (const { path, project } of liveFiles) {
          const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
          if (sf)
            yield {
              work: collectWork(state, path, sf),
              checker: project.checker,
              program: project.program,
            };
          if ((++count & 15) === 0) api.clearSourceFileCache?.();
        }
      }
      resolveProjectWorks(state, singleProjectWorks(), buildPartialAlready);
      snap.dispose();
      state.lap('resolve');
    } else {
      // Multi-project repositories: stream one project and one SourceFile at a time so at most one
      // TypeChecker in Go and one SourceFile AST in V8 reside in memory at once.
      let openCfg: string | null = null;
      let curSnap: AnyNode = null;
      const seen1 = new Set<string>();
      for (const planned of plan.projects) {
        const nextSnap = api.updateSnapshot({
          openProjects: [planned.config],
          ...(openCfg ? { closeProjects: [openCfg] } : {}),
        });
        curSnap?.dispose?.();
        curSnap = nextSnap;
        openCfg = planned.config;
        const project = curSnap.getProject(planned.config);
        if (!project) {
          state.parseFailures += planned.files.length;
          continue;
        }
        for (const path of planned.files) {
          if (seen1.has(path)) continue;
          const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
          if (!sf) {
            state.parseFailures++;
            continue;
          }
          seen1.add(path);
          state.analysed.push({ path, sha256: state.shaOf.get(path) ?? '' });
          state.fileByCanon.set(String((sf as AnyNode).path), path);
          walkHeader(state, path, sf as AnyNode);
          if ((seen1.size & 15) === 0) api.clearSourceFileCache?.();
        }
        api.clearSourceFileCache?.();
        (globalThis as { gc?: () => void }).gc?.();
      }
      for (const s of state.importSpecs)
        if (state.namespaceExports.has(s.imported)) state.moduleNames.add(s.local);
      closeScriptBarrels(state);
      state.lap('walk');

      const seen2 = new Set<string>();
      for (const planned of plan.projects) {
        if (openCfg !== planned.config) {
          const nextSnap = api.updateSnapshot({
            openProjects: [planned.config],
            ...(openCfg ? { closeProjects: [openCfg] } : {}),
          });
          curSnap?.dispose?.();
          curSnap = nextSnap;
          openCfg = planned.config;
        }
        const project = curSnap.getProject(planned.config);
        if (!project) continue;
        const buildPartialAlready =
          state.scriptFiles.unanalysed + state.stringCode > 0 ||
          plan.leftOut > 0 ||
          state.parseFailures > 0;
        function* streamProjectWorks(): Generator<{
          work: FileWork;
          checker: AnyNode;
          program?: AnyNode;
        }> {
          let count = 0;
          for (const path of planned.files) {
            if (!seen1.has(path) || seen2.has(path)) continue;
            const sf = project.program.getSourceFile(`${VROOT}/${path}`) as SourceFile | undefined;
            if (!sf) continue;
            seen2.add(path);
            yield {
              work: collectWork(state, path, sf),
              checker: project.checker,
              program: project.program,
            };
            if ((++count & 15) === 0) api.clearSourceFileCache?.();
          }
        }
        resolveProjectWorks(state, streamProjectWorks(), buildPartialAlready);
        api.clearSourceFileCache?.();
        (globalThis as { gc?: () => void }).gc?.();
      }
      if (openCfg) {
        const endSnap = api.updateSnapshot({ closeProjects: [openCfg] });
        curSnap?.dispose?.();
        endSnap.dispose();
      }
      state.lap('resolve');
    }
  } finally {
    api.close();
  }

  return finalizePreciseFacts(state);
}
