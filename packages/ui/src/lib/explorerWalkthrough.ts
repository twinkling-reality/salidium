/**
 * Whether Guided mode still has to ask for a walkthrough. Any answer settles it, an empty one
 * included: a repository with nothing to walk through has no steps, and asking again would go on
 * for as long as the page is open.
 */
export function needsWalkthrough(learnMode: string, answer: object | null): boolean {
  return learnMode === 'guided' && answer === null;
}
