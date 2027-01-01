import { LABELS } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import type { ReactNode } from 'react';
import { useAppStore } from '../../store/appStore.ts';
import { Ending } from './parts.tsx';
import { openStep } from './Way.tsx';

/** A recorded thing that leads to its step, or to its raw record when no step is known. */
export function ToStep({
  page,
  step,
  raw,
  children,
}: {
  page: SessionPage;
  step?: string;
  raw?: string;
  children: ReactNode;
}) {
  const openRaw = useAppStore((s) => s.openRaw);
  if (!step && !raw) return children;
  return (
    <button
      type="button"
      className="sp-go"
      onClick={() => {
        if (step) openStep(step);
        else if (raw) openRaw(page.id, raw);
      }}
    >
      {children}
      <Ending>{step ? LABELS.toStep : LABELS.toRaw}</Ending>
    </button>
  );
}
