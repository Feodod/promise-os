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
 * TOOL_ERROR      – server answered with an error for this call. The operation was not performed
 *                   (for mutating tools only when the error is a definitive request validation error).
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

/** Transport-level credential rejection: HTTP 401/403 from the MCP endpoint or the SDK's UnauthorizedError. */
function isTransportAuthError(e: unknown): boolean {
  if (e instanceof StreamableHTTPError && (e.code === 401 || e.code === 403)) return true;
  return e instanceof Error && e.name === "UnauthorizedError";
}

/**
 * For connect and tools/list only (no tool has run yet), a message mentioning 401/403 is a safe AUTH guess.
 * Never used for tools/call: a JSON-RPC error such as "…на 403.00 RUB" must not turn into AUTH there.
 */
function isAuthError(e: unknown): boolean {
  return isTransportAuthError(e) || (e instanceof Error && /\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(e.message));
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
 * Errors raised AFTER the tool handler ran (the MCP SDK validates the tool output only after execution,
 * or YooKassa's answer could not be parsed). The payment may already exist, so these are never definitive.
 */
const AFTER_EXECUTION = /output validation|output schema|structured content|некорректн\S*\s+ответ|в ответе/i;

/**
 * Markers of a refusal that happened BEFORE anything was created: YooKassa's invalid_request / HTTP 400,
 * the SDK's input validation or unknown-tool error, a Russian parameter validation message.
 */
const DEFINITIVE_REJECTION =
  /\binvalid_request\b|\bnot_supported\b|["']?code["']?\s*[:=]\s*["']?forbidden\b|input validation error|\btool \S+ (?:not found|disabled)\b|\b(?:status|code|http)["\s:=_]*400\b|некорректное значение|обязательн\S*\s+параметр/i;

/** YooKassa refused the shop credentials (HTTP 401): nothing was executed, the integration needs a new token. */
const CREDENTIALS_REJECTED = /\binvalid_credentials\b/i;

function payloadText(payload: unknown): string {
  if (payload === null || payload === undefined) return "";
  return typeof payload === "string" ? payload : JSON.stringify(payload);
}

/** How an isError payload refused the request before execution, or null when the outcome is unknown. */
export function rejectionKind(payload: unknown): "AUTH" | "TOOL_ERROR" | null {
  const text = payloadText(payload);
  if (!text || AFTER_EXECUTION.test(text)) return null;
  if (CREDENTIALS_REJECTED.test(text)) return "AUTH";
  return DEFINITIVE_REJECTION.test(text) ? "TOOL_ERROR" : null;
}

/** True only when an isError payload clearly says the request was refused before anything was created. */
export function isDefinitiveRejection(payload: unknown): boolean {
  return rejectionKind(payload) !== null;
}

/** JSON-RPC errors that mean the server refused the request before running the tool. */
const REQUEST_REJECTED_CODES: number[] = [ErrorCode.ParseError, ErrorCode.InvalidRequest, ErrorCode.MethodNotFound, ErrorCode.InvalidParams];

/**
 * Call one tool. `mutating` tools (create_*) turn transport-level uncertainty into OUTCOME_UNKNOWN;
 * read-only tools can be retried safely, so the same failures are reported as NOT_SENT.
 * An isError result of a mutating tool is OUTCOME_UNKNOWN unless the payload is a definitive
 * validation error: an upstream timeout / HTTP 500 inside the MCP server may still have created it.
 */
export async function callTool(cfg: McpConnectionConfig, name: string, args: Record<string, unknown>, mutating: boolean): Promise<unknown> {
  const client = await connect(cfg);
  try {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: cfg.timeoutMs });
    const payload = parseToolResult(result as { structuredContent?: unknown; content?: unknown });
    if (result.isError) {
      const rejection = rejectionKind(payload);
      if (rejection === "AUTH") {
        throw new McpCallError("AUTH", `ЮKassa отклонила учётные данные магазина при ${name} (invalid_credentials) — операция не выполнена`, payload);
      }
      if (mutating && !rejection) {
        throw new McpCallError("OUTCOME_UNKNOWN", `${name} вернул ошибку без признака отказа до выполнения — результат операции неизвестен`, payload);
      }
      throw new McpCallError("TOOL_ERROR", `ЮKassa вернула ошибку инструмента ${name}`, payload);
    }
    if (payload && typeof payload === "object" && "_unparsedText" in payload) {
      throw new McpCallError(mutating ? "OUTCOME_UNKNOWN" : "TOOL_ERROR", `Ответ ${name} не удалось разобрать как JSON`, payload);
    }
    return payload;
  } catch (e) {
    if (e instanceof McpCallError) throw e;
    // Only a transport 401/403 means "not executed". A JSON-RPC error is always classified by its code below.
    if (!(e instanceof McpError) && isTransportAuthError(e)) throw new McpCallError("AUTH", "MCP-сервер отклонил токен при tools/call");
    if (e instanceof McpError) {
      if (e.code === ErrorCode.RequestTimeout || e.code === ErrorCode.ConnectionClosed) {
        throw new McpCallError(mutating ? "OUTCOME_UNKNOWN" : "NOT_SENT", `Нет ответа MCP (${e.message})`);
      }
      // A JSON-RPC error response. For a mutating tool only "request rejected" codes are definitive;
      // an internal error may come from inside the tool after YooKassa was already called, and the
      // SDK reports output-schema failures (checked after execution) as InvalidParams/InvalidRequest.
      if (mutating && (!REQUEST_REJECTED_CODES.includes(e.code) || AFTER_EXECUTION.test(e.message))) {
        throw new McpCallError("OUTCOME_UNKNOWN", `MCP ошибка ${e.code} при ${name}: ${e.message} — результат операции неизвестен`);
      }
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
