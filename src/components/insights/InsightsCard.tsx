import React from 'react';
import { ArrowUpRight } from 'lucide-react';

interface Props {
  title: string;
  subtitle?: string;
  tone?: 'glass' | 'spotlight';
  accent?: string;
  className?: string;
  contentClassName?: string;
  children: React.ReactNode;
  action?: React.ReactNode;
  onDrill?: () => void;
  drillLabel?: string;
  /** Stagger index for the entrance choreography. */
  index?: number;
  /** Kept in the API so callers do not change; the glow itself is gone. */
  glow?: boolean;
}

/**
 * The Insight card, on the flat language.
 *
 * WHAT CHANGED AND WHY
 * This used to be a machined tray with a glass pane inside it, a backdrop blur
 * per card and a coloured bloom behind the content. On a board with ten cards
 * that was ten blur layers re-rasterizing under a scroll, ten blooms competing
 * with the accent colour, and a "spotlight" card that was a different material
 * from its neighbours — three ways of saying "this one matters" before the
 * reader had read a single number.
 *
 * Now every card is the same plane, and the only emphasis is a 2px accent rule
 * under the title, in the card's own series colour. The colour identifies the
 * series on the chart; it is not decoration and not elevation.
 *
 * The drill arrow stays exactly where it was, with the same accessible name, so
 * "view the records behind this number" is still one predictable control.
 */
export const InsightsCard: React.FC<Props> = ({
  title,
  subtitle,
  tone = 'glass',
  accent = '#818cf8',
  className = '',
  contentClassName = '',
  children,
  action,
  onDrill,
  drillLabel = 'records',
  index = 0,
}) => {
  const style = {
    '--insight-accent': accent,
    '--insight-i': index,
  } as React.CSSProperties;

  return (
    <section
      className={`ds-plane insight-rise flex h-full flex-col overflow-hidden ${className}`}
      style={style}
      data-tone={tone}
    >
      <header className="flex items-start justify-between gap-3 px-5 pb-2 pt-4">
        <div className="min-w-0">
          <span
            aria-hidden
            className="insight-accent-bar"
            style={{ backgroundColor: 'var(--insight-accent)' }}
          />
          <h3 className="text-[13px] font-bold leading-tight tracking-[-0.01em] text-ds-ink">
            {title}
          </h3>
          {subtitle && (
            <p className="mt-0.5 text-[10.5px] font-semibold text-ink-muted">{subtitle}</p>
          )}
        </div>

        {action ??
          (onDrill ? (
            <button
              type="button"
              onClick={onDrill}
              aria-label={`View ${drillLabel} behind ${title}`}
              title={`View ${drillLabel}`}
              className="insight-drill text-ds-accent"
            >
              <ArrowUpRight className="h-[15px] w-[15px]" strokeWidth={1.7} aria-hidden />
            </button>
          ) : null)}
      </header>

      <div className={`flex min-h-0 flex-1 flex-col px-5 pb-5 pt-1 ${contentClassName}`}>
        {children}
      </div>
    </section>
  );
};
