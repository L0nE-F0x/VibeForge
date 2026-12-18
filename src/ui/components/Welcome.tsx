import type { LucideIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import { Empty, cx } from "./ui.js";

// What a view with a list shows until something in it is chosen: what the view is for, its main
// action, and a few shortcuts taken from what is there. Agents, Skills, Routines, Runs, Tasks and
// Code share it; Chat puts the same lists under its message box (see Session.tsx). The lists stay
// short on purpose: everything else is one click away in the view's own list.

export function Welcome({
  icon,
  title,
  body,
  actions,
  children,
  below,
}: {
  icon: LucideIcon;
  title: ReactNode;
  body: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  /** Under a list rather than beside it: part of the page, not a scrolling area of its own. */
  below?: boolean;
}) {
  const id = useId();
  return (
    <section className={cx("welcome", below && "below")} aria-labelledby={id}>
      <div className="welcome-inner">
        <Empty icon={icon} title={title} titleId={id} actions={actions}>
          {body}
        </Empty>
        {children}
      </div>
    </section>
  );
}

/**
 * One short list on a welcome screen. With nothing in it, it isn't there; with more than it shows,
 * its heading says how many, and `more` (where the list has nowhere else to be seen) shows the rest.
 */
export function WelcomeList<T>({
  title,
  items,
  limit = 3,
  row,
  more,
}: {
  title: string;
  items: readonly T[];
  limit?: number;
  row: (item: T) => ReactNode;
  more?: { label: string; onClick: () => void };
}) {
  const id = useId();
  if (!items.length) return null;
  return (
    <div className="welcome-list" role="group" aria-labelledby={id}>
      <h3 className="section-title" id={id}>
        {title}
        {items.length > limit && <span className="count">{items.length}</span>}
      </h3>
      {items.slice(0, limit).map(row)}
      {more && items.length > limit && (
        <button type="button" className="welcome-more" onClick={more.onClick}>
          {more.label}
        </button>
      )}
    </div>
  );
}

/** A row that opens one thing. Runs use RunRow, which looks the same. */
export function WelcomeRow({ icon, title, meta, end, wants, onClick }: { icon: ReactNode; title: ReactNode; meta?: ReactNode; end?: ReactNode; wants?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={cx("run-row", wants && "needs-you")} onClick={onClick}>
      {icon}
      <span className="vstack grow" style={{ gap: 1 }}>
        <span className="title truncate">{title}</span>
        {meta && <span className="meta truncate-2">{meta}</span>}
      </span>
      {end && <span className="meta when">{end}</span>}
    </button>
  );
}
