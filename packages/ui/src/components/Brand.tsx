const MARK_VIEWBOX_WIDTH = 100;
const MARK_VIEWBOX_HEIGHT = 100;

export interface BrandMarkProps {
  /** The rendered height in CSS pixels. Width follows the mark's native 1:1 aspect ratio. */
  size?: number;
  className?: string;
  /** Set when nearby visible text already names Salidium. */
  decorative?: boolean;
  /** Accessible name used when the mark stands alone. */
  label?: string;
}

/**
 * The canonical Parted Damascus Arch mark. Keep these paths in sync with
 * `assets/brand/salidium-mark.svg`; inlining them lets `currentColor` follow the active theme.
 */
export function BrandMark({
  size = 24,
  className,
  decorative = false,
  label = 'Salidium',
}: BrandMarkProps) {
  return (
    <svg
      className={className}
      viewBox={`0 0 ${MARK_VIEWBOX_WIDTH} ${MARK_VIEWBOX_HEIGHT}`}
      width={(size * MARK_VIEWBOX_WIDTH) / MARK_VIEWBOX_HEIGHT}
      height={size}
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : label}
      focusable="false"
    >
      <path
        fill="currentColor"
        d="M 16.5 87.5 L 16.5 46.81 A 22.5 22.5 0 0 1 25.16 29.07 L 47.7 11.49 L 47.7 33.68 L 35.92 42.87 A 5 5 0 0 0 34 46.81 L 34 87.5 Q 34 89.5 32 89.5 L 18.5 89.5 Q 16.5 89.5 16.5 87.5 Z"
      />
      <path
        fill="currentColor"
        d="M 83.5 87.5 L 83.5 46.81 A 22.5 22.5 0 0 0 74.84 29.07 L 52.3 11.49 L 52.3 33.68 L 64.08 42.87 A 5 5 0 0 1 66 46.81 L 66 87.5 Q 66 89.5 68 89.5 L 81.5 89.5 Q 83.5 89.5 83.5 87.5 Z"
      />
    </svg>
  );
}

export interface BrandLockupProps {
  markSize?: number;
  className?: string;
}

/** The production lockup: vector mark plus live, accessible product-name text. */
export function BrandLockup({ markSize = 24, className }: BrandLockupProps) {
  const classes = ['brand-lockup', className].filter(Boolean).join(' ');

  return (
    <span className={classes}>
      <BrandMark size={markSize} className="brand-lockup-mark" decorative />
      <span className="brand-lockup-name">Salidium</span>
    </span>
  );
}
