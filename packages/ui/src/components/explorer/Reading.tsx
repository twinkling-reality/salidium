import type { GraphOverviewDto } from '../../api/explorerClient.ts';
import { many } from '../../lib/checkKind.ts';
import { File, Group, OpenRow, Row } from './parts.tsx';
import { drawnOf } from './projectParts.ts';
import type { Project } from './useProject.ts';

const NONE = new Set<string>();

/** The parts as a list, for whoever would rather read than look at a map. */
export function Reading({
  project,
  overview,
  open,
}: {
  project: Project;
  overview: GraphOverviewDto;
  open: (path: string, lines: number) => void;
}) {
  const { names, choose, prefer } = project;
  const main = drawnOf(overview.subsystems, NONE, false);
  const rest = overview.subsystems.filter((one) => !main.includes(one));
  const lineOf = (part: (typeof main)[number]) => {
    const uses = overview.edges.filter(({ from, to }) => from === part.id && to !== part.id);
    const used = [...new Set(uses.map(({ to }) => names.get(to)))].filter(Boolean).join(', ');
    return (
      <OpenRow key={part.id} name={names.get(part.id)} end={many(part.fileCount, 'file')}>
        {used && <p className="sp-note">Uses {used}</p>}
        {part.filePaths.slice(0, 6).map((path) => (
          <Row key={path} name={<File path={path} />} act={() => open(path, part.lineCount)} />
        ))}
        <div className="sp-box-acts">
          <button
            type="button"
            className="sp-press"
            onClick={() => open(part.primaryLoc.path, part.primaryLoc.endLine)}
          >
            View code
          </button>
          <button
            type="button"
            className="sp-press"
            onClick={() => {
              prefer({ learnMode: 'diagram' });
              void choose(part.id);
            }}
          >
            Show on map
          </button>
        </div>
      </OpenRow>
    );
  };
  return (
    <div className="ex-list" data-testid="explorer-brief-view">
      <Group title="Parts">{main.map(lineOf)}</Group>
      {rest.length > 0 && <Group title="Tests, tools and more">{rest.map(lineOf)}</Group>}
    </div>
  );
}
