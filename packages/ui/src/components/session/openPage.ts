import type { SessionPage } from '@salidium/protocol';
import { useEffect } from 'react';
import { create } from 'zustand';

/** The page that is open. Settings stand beside it and name its model and what it used. */
export const useOpenPage = create<{ page?: SessionPage }>(() => ({}));

export function useAsOpenPage(page: SessionPage | undefined): void {
  useEffect(() => {
    useOpenPage.setState({ page });
    return () => useOpenPage.setState({ page: undefined });
  }, [page]);
}
