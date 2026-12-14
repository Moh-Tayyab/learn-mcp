import { useState } from "react";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

export interface WidgetToolState<TData> {
  readonly app: ReturnType<typeof useApp>["app"];
  readonly isConnected: boolean;
  readonly connectError: Error | null;
  readonly data: TData | null;
  readonly setData: (next: TData | null) => void;
  readonly toolError: string | null;
  readonly setToolError: (msg: string | null) => void;
  readonly busy: boolean;
  readonly runServerTool: <TResult = TData>(
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: true; data: TResult } | { ok: false; error: string }>;
}

/**
 * Extract typed structured payload or JSON text fallback from an MCP tool result
 * without relying on host-specific extensions.
 */
export function parseToolResultPayload<TData>(result: CallToolResult): {
  data: TData | null;
  error: string | null;
} {
  const firstText = result.content?.find((c) => c.type === "text")?.text;
  if (result.isError) {
    return {
      data: null,
      error: firstText ?? "Tool call returned an error.",
    };
  }

  if (result.structuredContent && typeof result.structuredContent === "object") {
    return {
      data: result.structuredContent as TData,
      error: null,
    };
  }

  if (typeof firstText === "string" && firstText.trim().startsWith("{")) {
    try {
      return {
        data: JSON.parse(firstText) as TData,
        error: null,
      };
    } catch {
      // Ignore plain prose text fallback.
    }
  }

  return {
    data: null,
    error: "Tool completed without structured UI payload.",
  };
}

export function useMcpWidget<TData>(appName: string): WidgetToolState<TData> {
  const [data, setData] = useState<TData | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { app, isConnected, error } = useApp({
    appInfo: { name: appName, version: "0.9.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = () => {
        setToolError(null);
      };
      createdApp.ontoolresult = (result) => {
        const parsed = parseToolResultPayload<TData>(result);
        if (parsed.error) {
          setToolError(parsed.error);
        } else if (parsed.data) {
          setToolError(null);
          setData(parsed.data);
        }
      };
      createdApp.ontoolcancelled = (params) => {
        setToolError(params.reason ?? "Tool execution was cancelled.");
      };
      createdApp.onerror = (err) => {
        setToolError(err instanceof Error ? err.message : String(err));
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  const runServerTool = async <TResult = TData>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: true; data: TResult } | { ok: false; error: string }> => {
    if (!app) {
      const msg = "Host connection is still initializing.";
      setToolError(msg);
      return { ok: false, error: msg };
    }
    setBusy(true);
    setToolError(null);
    try {
      const result = await app.callServerTool({ name, arguments: args });
      const parsed = parseToolResultPayload<TResult>(result);
      if (parsed.error || !parsed.data) {
        const msg = parsed.error ?? `Tool "${name}" returned no structured data.`;
        setToolError(msg);
        return { ok: false, error: msg };
      }
      return { ok: true, data: parsed.data };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setToolError(msg);
      return { ok: false, error: msg };
    } finally {
      setBusy(false);
    }
  };

  return {
    app,
    isConnected,
    connectError: error,
    data,
    setData,
    toolError,
    setToolError,
    busy,
    runServerTool,
  };
}

export function formatMoney(amount: number, currency = "PKR"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency || "PKR",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(safe);
  } catch {
    return `${currency} ${safe.toFixed(2)}`;
  }
}

export function formatCount(value: number): string {
  return new Intl.NumberFormat("en-US").format(Number.isFinite(value) ? value : 0);
}
