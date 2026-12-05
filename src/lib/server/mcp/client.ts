import "server-only";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { DiscoveredTool } from "../repo";

/**
 * Thin, server-only wrapper around the official MCP TypeScript SDK (Streamable HTTP, JSON-RPC 2.0).
 * One short-lived MCP session per operation: connect → (tools/list | tools/call) → close.
 * The bearer token never leaves this module except in the Authorization header.
 */

export type McpConnectionConfig = {
  url: string;
  token: string;
  gatewayId?: string | null;
  timeoutMs: number;
};

/**
 * NOT_SENT        – failed before tools/call left the app (connect/initialize/discovery). Safe to retry.
 * AUTH            – server rejected credentials. Nothing was executed.
 * TOOL_ERROR      – server answered with an error for this call. The operation was not performed.
 * OUTCOME_UNKNOWN – the call may have reached YooKassa but we have no reliable answer. Never retry blindly.
 */
export type McpFailureKind = "NOT_SENT" | "AUTH" | "TOOL_ERROR" | "OUTCOME_UNKNOWN";

export class McpCallError extends Error {
  constructor(
    public readonly kind: McpFailureKind,
    message: string,
    public readonly providerPayload?: unknown,
  ) {
    super(message);
  }
}

export type TransportFactory = (cfg: McpConnectionConfig) => Transport;

const defaultTransportFactory: TransportFactory = (cfg) =>
  new StreamableHTTPClientTransport(new URL(cfg.url), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        // Documented by YooKassa for sub-account flows; the header form is the recommended one.
        ...(cfg.gatewayId ? { "Mcp-Param-Gateway-Id": cfg.gatewayId } : {}),
      },
    },
  });

let transportFactory: TransportFactory = defaultTransportFactory;

/** Test-only seam: integration tests plug an in-memory MCP server here. Disabled outside tests. */
export function setTransportFactoryForTests(factory: TransportFactory | null) {
  if (process.env.NODE_ENV !== "test" && process.env.VITEST !== "true") {
    throw new Error("Transport override is only allowed in tests");
  }
  transportFactory = factory ?? defaultTransportFactory;
}

function isAuthError(e: unknown): boolean {
  if (e instanceof StreamableHTTPError && (e.code === 401 || e.code === 403)) return true;
  return e instanceof Error && (e.name === "UnauthorizedError" || /\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(e.message));
}

async function connect(cfg: McpConnectionConfig): Promise<Client> {
  const client = new Client({ name: "promise-os", version: "1.0.0" });
  try {
    await client.connect(transportFactory(cfg), { timeout: cfg.timeoutMs });
    return client;
  } catch (e) {
    await client.close().catch(() => undefined);
    if (isAuthError(e)) throw new McpCallError("AUTH", "MCP-сервер отклонил токен (401/403). Нужен новый токен.");
    throw new McpCallError("NOT_SENT", `Не удалось подключиться к MCP: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function discoverTools(cfg: McpConnectionConfig): Promise<DiscoveredTool[]> {
  const client = await connect(cfg);
  try {
    const tools: DiscoveredTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: cfg.timeoutMs });
      for (const t of page.tools) {
        tools.push({ name: t.name, description: t.description ?? null, inputSchema: t.inputSchema ?? null });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  } catch (e) {
    if (e instanceof McpCallError) throw e;
    if (isAuthError(e)) throw new McpCallError("AUTH", "MCP-сервер отклонил токен при tools/list");
    throw new McpCallError("NOT_SENT", `tools/list не выполнен: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Extract the tool payload: structuredContent if present, else JSON inside text content. */
export function parseToolResult(result: { structuredContent?: unknown; content?: unknown; isError?: unknown }): unknown {
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((c): c is { type: "text"; text: string } => Boolean(c) && typeof c === "object" && (c as { type?: string }).type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Some servers wrap JSON in prose or code fences; take the outermost JSON object.
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        /* fallthrough */
      }
    }
    return { _unparsedText: text };
  }
}

/**
 * Call one tool. `mutating` tools (create_*) turn transport-level uncertainty into OUTCOME_UNKNOWN;
 * read-only tools can be retried safely, so the same failures are reported as NOT_SENT.
 */
export async function callTool(cfg: McpConnectionConfig, name: string, args: Record<string, unknown>, mutating: boolean): Promise<unknown> {
  const client = await connect(cfg);
  try {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: cfg.timeoutMs });
    const payload = parseToolResult(result as { structuredContent?: unknown; content?: unknown });
    if (result.isError) {
      throw new McpCallError("TOOL_ERROR", `ЮKassa вернула ошибку инструмента ${name}`, payload);
    }
    if (payload && typeof payload === "object" && "_unparsedText" in payload) {
      throw new McpCallError(mutating ? "OUTCOME_UNKNOWN" : "TOOL_ERROR", `Ответ ${name} не удалось разобрать как JSON`, payload);
    }
    return payload;
  } catch (e) {
    if (e instanceof McpCallError) throw e;
    if (isAuthError(e)) throw new McpCallError("AUTH", "MCP-сервер отклонил токен при tools/call");
    if (e instanceof McpError) {
      if (e.code === ErrorCode.RequestTimeout || e.code === ErrorCode.ConnectionClosed) {
        throw new McpCallError(mutating ? "OUTCOME_UNKNOWN" : "NOT_SENT", `Нет ответа MCP (${e.message})`);
      }
      // A JSON-RPC error response from the server: the call was rejected.
      throw new McpCallError("TOOL_ERROR", `MCP ошибка ${e.code}: ${e.message}`);
    }
    if (e instanceof StreamableHTTPError && e.code !== undefined && e.code >= 400 && e.code < 500) {
      throw new McpCallError("TOOL_ERROR", `MCP HTTP ${e.code}`);
    }
    throw new McpCallError(mutating ? "OUTCOME_UNKNOWN" : "NOT_SENT", `Сбой связи с MCP: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}
