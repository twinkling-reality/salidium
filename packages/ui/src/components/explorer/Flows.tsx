import type { DataflowFindingDto } from '../../api/explorerClient.ts';
import { Few, Group, type OpenCode, OpenRow, Row, readAlike } from './parts.tsx';

const FROM: Readonly<Record<DataflowFindingDto['sourceKind'], string>> = {
  http: 'Request',
  ipc: 'Message',
  cli: 'Command line',
};
const INTO: Readonly<Record<DataflowFindingDto['sinkKind'], string>> = {
  sql: 'SQL',
  shell: 'a shell',
  'fs-path': 'a file path',
  'raw-html': 'raw HTML',
  ssrf: 'a request to elsewhere',
  'dynamic-exec': 'code that runs',
  'open-redirect': 'a redirect',
};
const ROLES: Readonly<Record<string, string>> = {
  source: 'comes in',
  assign: 'kept',
  call: 'passed on',
  sink: 'used',
};
const MOST = 16;

/**
 * Where something from outside reaches a place that can do harm. With none nothing stands here, since
 * the search can miss one.
 */
export function Flows({
  list,
  total = list.length,
  openCode,
}: {
  list: readonly DataflowFindingDto[];
  /** All that were found, when `list` holds the first ones only. */
  total?: number;
  openCode: OpenCode;
}) {
  if (total === 0) return null;
  const isAlike = readAlike(list, (one) => `${one.sourceKind} ${one.sinkKind} ${one.path}`);
  return (
    <Group title="Data Flows" testId="dataflow-trace-explorer">
      <Few list={list.slice(0, MOST)} all={total}>
        {(one) => {
          const name = `${FROM[one.sourceKind]} reaches ${INTO[one.sinkKind]}`;
          const { trace, detail, path } = one;
          const all = trace.length > 0 ? trace.map(({ loc }) => loc) : [one.sourceLoc, one.sinkLoc];
          return (
            <OpenRow
              key={one.id}
              testId="dataflow-trace-card"
              name={name}
              end={`${path.slice(path.lastIndexOf('/') + 1)}${isAlike(one) ? `:${one.sinkLoc.startLine}` : ''}`}
            >
              {detail && <p className="sp-note">{detail}</p>}
              {trace.map((step) => (
                <Row
                  key={`${step.role} ${step.symbol} ${step.loc.path} ${step.loc.startLine}`}
                  testId="dataflow-trace-step"
                  name={<code>{step.symbol}</code>}
                  end={ROLES[step.role] ?? step.role}
                  title={step.detail}
                  act={() => openCode({ title: step.symbol, locs: [step.loc], note: step.detail })}
                />
              ))}
              <div className="sp-box-acts">
                <button
                  type="button"
                  className="sp-press"
                  data-testid="pin-dataflow-pack-btn"
                  onClick={() => openCode({ title: name, locs: all, note: detail })}
                >
                  Open Code
                </button>
              </div>
            </OpenRow>
          );
        }}
      </Few>
    </Group>
  );
}
