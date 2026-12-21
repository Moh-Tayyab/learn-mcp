import type { ReactNode } from "react";

interface WidgetShellProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly orgId?: string;
  readonly tier?: string;
  readonly currency?: string;
  readonly isConnected: boolean;
  readonly connectError: Error | null;
  readonly toolError: string | null;
  readonly loadingLabel?: string;
  readonly hasData: boolean;
  readonly children: ReactNode;
}

export function WidgetShell(props: WidgetShellProps) {
  return (
    <main className="sr-shell">
      <header className="sr-header">
        <div>
          <h1 className="sr-title">{props.title}</h1>
          {props.subtitle ? <p className="sr-subtitle">{props.subtitle}</p> : null}
        </div>
        <div className="sr-pill-row" aria-label="Tenant context">
          {props.orgId ? (
            <span className="sr-pill sr-pill-mono" title="Active authenticated company ID">
              {props.orgId}
            </span>
          ) : null}
          {props.tier ? <span className="sr-pill">{props.tier}</span> : null}
          {props.currency ? <span className="sr-pill">{props.currency}</span> : null}
        </div>
      </header>

      {props.connectError ? (
        <div role="alert" className="sr-banner sr-banner-error">
          Failed to connect to MCP host: {props.connectError.message}
        </div>
      ) : null}

      {props.toolError ? (
        <div role="alert" className="sr-banner sr-banner-error">
          {props.toolError}
        </div>
      ) : null}

      {!props.hasData && !props.connectError && !props.toolError ? (
        <div role="status" aria-live="polite" className="sr-card sr-progress-wrap">
          <span className="sr-subtitle">
            {props.isConnected
              ? (props.loadingLabel ?? "Waiting for server data…")
              : "Connecting to Stockroom MCP…"}
          </span>
          <progress
            className="sr-progress"
            aria-label={props.loadingLabel ?? "Loading widget data"}
          />
        </div>
      ) : null}

      {props.hasData ? props.children : null}
    </main>
  );
}

export interface KpiCardProps {
  readonly label: string;
  readonly value: string;
  readonly hint?: string;
  readonly deltaText?: string;
  readonly deltaTone?: "positive" | "negative" | "neutral";
}

export function KpiGrid(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <section className="sr-kpi-grid" aria-label={props.label}>
      {props.children}
    </section>
  );
}

export function KpiCard(props: KpiCardProps) {
  const toneClass =
    props.deltaTone === "positive"
      ? "sr-kpi-delta-positive"
      : props.deltaTone === "negative"
        ? "sr-kpi-delta-negative"
        : "sr-kpi-delta-neutral";

  return (
    <div className="sr-kpi-card">
      <div className="sr-kpi-label">{props.label}</div>
      <div className="sr-kpi-value">{props.value}</div>
      {props.deltaText ? (
        <div className={`sr-kpi-delta ${toneClass}`}>{props.deltaText}</div>
      ) : null}
      {props.hint ? <div className="sr-hint">{props.hint}</div> : null}
    </div>
  );
}

export function TargetProgress(props: {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly max: number;
  readonly summaryText: string;
  readonly completed?: boolean;
}) {
  const safeMax = Math.max(1, props.max);
  const clamped = Math.max(0, Math.min(safeMax, props.value));
  return (
    <div className="sr-card sr-progress-wrap">
      <div className="sr-progress-header">
        <label htmlFor={props.id} className="sr-label" style={{ marginBottom: 0 }}>
          {props.label}
        </label>
        <span className="sr-subtitle sr-mono">{props.summaryText}</span>
      </div>
      <progress
        id={props.id}
        className="sr-progress"
        value={clamped}
        max={safeMax}
        data-status={props.completed ? "completed" : "working"}
      />
    </div>
  );
}
