import {
  RELAY_PROTOCOL_VERSION,
  RELAY_SERVICE_NAME,
  normalizeTokenHash,
  parseRelayChannelPath,
  relayRoomProof,
  sha256Hex,
} from "./protocol.ts";
import { TeamRelayRoom, type RelayEnv } from "./room.ts";

export { TeamRelayRoom };
export type { RelayEnv };

const ROOM_INTERNAL_ORIGIN = "https://relay-room.internal";
const DEFAULT_CORS_HEADERS = "Content-Type, Authorization, X-Xtwork-Team-Token, X-Xtwork-Install-Id";
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export function buildCorsHeaders(request: Request, env: RelayEnv): Record<string, string> {
  const requestedHeaders = request.headers.get("Access-Control-Request-Headers")?.trim();
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": requestedHeaders || DEFAULT_CORS_HEADERS,
    "Access-Control-Max-Age": "86400",
  };

  const configured = env.ALLOWED_ORIGINS?.trim();
  if (!configured) {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }

  const origins = configured
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (origins.includes("*")) {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }

  const requestOrigin = request.headers.get("Origin")?.trim();
  if (requestOrigin && origins.includes(requestOrigin)) {
    headers["Access-Control-Allow-Origin"] = requestOrigin;
    headers.Vary = "Origin";
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function withCorsHeaders(response: Response, corsHeaders: Record<string, string>): Response {
  if (response.status === 101) {
    return response;
  }
  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders)) {
    if (key === "Vary") {
      const existing = merged.get("Vary");
      if (!existing) {
        merged.set("Vary", value);
      } else if (!existing.toLowerCase().includes(value.toLowerCase())) {
        merged.set("Vary", `${existing}, ${value}`);
      }
      continue;
    }
    if (!merged.has(key)) {
      merged.set(key, value);
    }
  }
  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}

function createRoomForwardRequest(request: Request, targetUrl: string): Request {
  if (request.method === "GET" || request.method === "HEAD") {
    return new Request(targetUrl, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
    });
  }
  return new Request(targetUrl, request as unknown as RequestInit);
}

const worker: ExportedHandler<RelayEnv> = {
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    const corsHeaders = buildCorsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse(
        {
          ok: true,
          service: RELAY_SERVICE_NAME,
          protocolVersion: RELAY_PROTOCOL_VERSION,
        },
        200,
        corsHeaders,
        { "Cache-Control": "no-store" },
      );
    }

    if (url.pathname === "/agent") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed" }, 405, corsHeaders);
      }
      const route = url.searchParams.get("th");
      const proof = relayRoomProof(route);
      const roomName = proof ? `v2:${proof}` : normalizeTokenHash(route);
      if (!roomName) {
        return jsonResponse({ error: "Invalid or missing th parameter" }, 400, corsHeaders);
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return jsonResponse(
          { error: "Expected WebSocket upgrade" },
          426,
          corsHeaders,
          { Upgrade: "websocket" },
        );
      }
      const roomId = env.TEAM_RELAY_ROOM.idFromName(roomName);
      const stub = env.TEAM_RELAY_ROOM.get(roomId);
      const targetUrl = `${ROOM_INTERNAL_ORIGIN}/agent?th=${proof ? route : roomName}`;
      const response = await stub.fetch(createRoomForwardRequest(request, targetUrl));
      return withCorsHeaders(response, corsHeaders);
    }

    const parsedChannel = parseRelayChannelPath(url.pathname);
    if (parsedChannel && parsedChannel.innerPath !== "/agent") {
      const proof = relayRoomProof(parsedChannel.code);
      const roomName = proof ? `v2:${proof}` : await sha256Hex(parsedChannel.code);
      const roomId = env.TEAM_RELAY_ROOM.idFromName(roomName);
      const stub = env.TEAM_RELAY_ROOM.get(roomId);
      const targetUrl = `${ROOM_INTERNAL_ORIGIN}${parsedChannel.innerPath}${url.search}`;
      const response = await stub.fetch(createRoomForwardRequest(request, targetUrl));
      return withCorsHeaders(response, corsHeaders);
    }

    return jsonResponse({ error: "Not found" }, 404, corsHeaders);
  },
};

export default worker;
