import type { ReactNode } from 'react';
import { Icon } from '../Icon.tsx';
import { say, Time } from './parts.tsx';

/**
 * One line of the record: when, what, and how much. With something inside it opens where it stands
 * and closes in its own line. `wide`: code or printed output, for which the record makes room.
 */
export function Line({
  id,
  of,
  at,
  name,
  size,
  className = '',
  wide = false,
  onOpen,
  children,
}: {
  id?: string;
  /** What lights up with it in the words. */
  of?: string;
  at?: string;
  name: ReactNode;
  size?: ReactNode;
  className?: string;
  wide?: boolean;
  onOpen?: () => void;
  children?: ReactNode;
}) {
  const inside = (
    <>
      <span className="sp-ln-time">{at && <Time at={at}>{say.clock(at)}</Time>}</span>{' '}
      <span className="sp-ln-name">{name}</span>{' '}
      {size && <span className="sp-ln-size">{size}</span>}
    </>
  );
  const own = `sp-ln ${className}`.trim();
  if (!children)
    return (
      <div className={own} id={id} data-of={of}>
        {inside}
      </div>
    );
  return (
    <details
      className={`sp-ln-of ${wide ? 'is-wide' : ''}`.trim()}
      id={id}
      onToggle={onOpen && (({ currentTarget }) => currentTarget.open && onOpen())}
    >
      <summary className={own} data-of={of}>
        {inside}
        <Icon name="close" />
      </summary>
      <div className="sp-inside">{children}</div>
    </details>
  );
}
