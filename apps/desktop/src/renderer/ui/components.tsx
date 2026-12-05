import type { KeyboardEventHandler, ReactNode, Ref } from "react";
import { Icon, type IconName } from "./icons.js";

// Building blocks with the class names of docs/prd/reference/baseline-ui.html, styled in style.css.

export function PageHeading({
  eyebrow,
  title,
  lead,
  actions,
  headingRef,
}: {
  eyebrow: string;
  title: string;
  lead?: string;
  actions?: ReactNode;
  /** Makes the heading a programmatic focus target (`tabIndex=-1`). */
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <div className="app-heading">
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1 ref={headingRef} tabIndex={headingRef === undefined ? undefined : -1}>{title}</h1>
        {lead !== undefined && <p>{lead}</p>}
      </div>
      {actions !== undefined && <div className="button-row">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  actions,
  children,
  label,
  titleId,
  titleRef,
  onKeyDown,
}: {
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
  label?: string;
  /** Id for the `h2`; the section is then named by it (`aria-labelledby`) instead of `label`. */
  titleId?: string;
  /** Makes the `h2` a programmatic focus target (`tabIndex=-1`). */
  titleRef?: Ref<HTMLHeadingElement>;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
}) {
  return (
    <section className="panel" aria-label={titleId === undefined ? label : undefined} aria-labelledby={titleId} onKeyDown={onKeyDown}>
      {(title !== undefined || actions !== undefined) && (
        <div className="panel-header">
          {title !== undefined && <h2 id={titleId} ref={titleRef} tabIndex={titleRef === undefined ? undefined : -1}>{title}</h2>}
          {actions}
        </div>
      )}
      <div className="panel-content">{children}</div>
    </section>
  );
}

export function MetricCard({ label, value, caption, icon, onClick, active }: {
  label: string;
  value: ReactNode;
  caption: string;
  icon: IconName;
  /** When set the card is a button (keyboard reachable) that applies its filter. */
  onClick?: () => void;
  active?: boolean;
}) {
  const body = (
    <>
      <div className="metric-top">
        {label}
        <Icon name={icon} />
      </div>
      <div className="metric-value">{value}</div>
      <div className="metric-caption">{caption}</div>
    </>
  );
  if (onClick === undefined) return <div className="metric-card">{body}</div>;
  return (
    <button type="button" className={active === true ? "metric-card active" : "metric-card"} aria-pressed={active === true} onClick={onClick}>
      {body}
    </button>
  );
}

export type Tone = "gray" | "blue" | "green" | "amber" | "red" | "purple";

export function Badge({ tone = "gray", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function EmptyState({ title, children, icon = "info" }: { title: string; children?: ReactNode; icon?: IconName }) {
  return (
    <div className="empty-state">
      <Icon name={icon} />
      <strong>{title}</strong>
      {children !== undefined && <p>{children}</p>}
    </div>
  );
}

const NOTICE_ICONS = { blue: "info", amber: "alert", red: "alert", green: "check-circle" } as const;

export function Notice({ tone = "blue", children }: { tone?: "blue" | "amber" | "red" | "green"; children: ReactNode }) {
  return (
    <div className={`note ${tone}`} role={tone === "red" ? "alert" : "status"}>
      <Icon name={NOTICE_ICONS[tone]} />
      <div>{children}</div>
    </div>
  );
}

/** A person's name; unknown or unnamed users carry their short id as a tooltip. */
export function PersonName({ text, title }: { text: string; title?: string }) {
  return title === undefined ? <span>{text}</span> : <span title={title}>{text}</span>;
}
