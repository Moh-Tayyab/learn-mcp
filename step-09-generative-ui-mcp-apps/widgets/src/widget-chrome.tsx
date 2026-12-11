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
        <div className="sr-card" aria-busy="true">
          {props.isConnected
            ? (props.loadingLabel ?? "Waiting for server data…")
            : "Connecting to Stockroom MCP…"}
        </div>
      ) : null}

      {props.hasData ? props.children : null}
    </main>
  );
}
