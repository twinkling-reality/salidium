import type { SessionSummary } from '@salidium/protocol';
import { useAppStore } from '../../store/appStore.ts';
import '../../styles/page.css';
import '../../styles/list.css';
import { useAround } from '../session/parts.tsx';

function useSessions(): SessionSummary[] {
  const sessions = useAppStore((s) => s.sessions);
  const order = useAppStore((s) => s.sessionOrder);
  return order.flatMap((id) => sessions[id] ?? []);
}

function Rows({ current }: { current?: string }) {
  const { to } = useAround();
  return (
    <ul>
      {useSessions().map(({ id, title }) => (
        <li key={id}>
          {/* The delete window finds the open session by this mark, so it stays `true`. */}
          <a href={to(id)} aria-current={id === current ? 'true' : undefined}>
            {title}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** All sessions, on a page of their own. */
export function SessionsPage(_: { now: number }) {
  return (
    <div className="sp">
      <main className="sp-main session-content" tabIndex={-1}>
        <Rows />
      </main>
    </div>
  );
}

/** The same sessions in a narrow column beside the page of one. */
export function SessionsBeside({ current }: { current: string; now: number }) {
  const open = useAppStore((s) => s.sidebarOpen);
  if (!open) return null;
  return (
    <nav className="side is-open sp-beside" aria-label="Sessions">
      <Rows current={current} />
    </nav>
  );
}
