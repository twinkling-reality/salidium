/**
 * What is being waited for, in words, beside the one ring that turns anywhere in the program. With
 * Reduce Motion the ring stands still and the words say the same.
 */
export function Loading({
  label,
  block = false,
}: {
  /** A ring with no words is a mystery. */
  label: string;
  /** Alone in a panel it has room around it. */
  block?: boolean;
}) {
  return (
    <span className={block ? 'loading is-block' : 'loading'} role="status">
      <span className="sp-works" aria-hidden="true" />
      {label}
    </span>
  );
}
