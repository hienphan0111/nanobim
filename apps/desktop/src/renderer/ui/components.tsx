import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons.js";

// Building blocks with the class names of docs/prd/reference/baseline-ui.html, styled in style.css.

export function PageHeading({
  eyebrow,
  title,
  lead,
  actions,
}: {
  eyebrow: string;
  title: string;
  lead?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="app-heading">
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1>{title}</h1>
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
}: {
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
  label?: string;
  /** Id for the `h2`; the section is then named by it (`aria-labelledby`) instead of `label`. */
  titleId?: string;
}) {
  return (
    <section className="panel" aria-label={titleId === undefined ? label : undefined} aria-labelledby={titleId}>
      {(title !== undefined || actions !== undefined) && (
        <div className="panel-header">
          {title !== undefined && <h2 id={titleId}>{title}</h2>}
          {actions}
        </div>
      )}
      <div className="panel-content">{children}</div>
    </section>
  );
}

export function MetricCard({ label, value, caption, icon }: { label: string; value: ReactNode; caption: string; icon: IconName }) {
  return (
    <div className="metric-card">
      <div className="metric-top">
        {label}
        <Icon name={icon} />
      </div>
      <div className="metric-value">{value}</div>
      <div className="metric-caption">{caption}</div>
    </div>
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
