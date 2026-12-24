import { useEffect, useState } from 'react';

/** The value once it has stood still for `ms`, for words that are read aloud and not over each other. */
export function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}
