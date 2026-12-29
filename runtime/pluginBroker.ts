import dns from "node:dns";
import type { LookupFunction } from "node:net";
import type { ChannelManager } from "./channelManager.ts";
import { requestPluginHttps } from "./gateway.ts";
import { assertSafeOutboundUrl } from "./providerCatalog.ts";

type ObjectValue = Record<string, unknown>;
type BrokerReply = { result: unknown } | { failure: string };
export type PluginBroker = (message: ObjectValue, signal: AbortSignal) => Promise<BrokerReply>;

const isObject = (value: unknown): value is ObjectValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const denied = new Error("destination_denied");
const tooLarge = new Error("response_too_large");
const invalid = new Error("invalid_request");

export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const first = addresses[0];
    if (!first) return callback(denied, "");
    try {
      for (const { address, family } of addresses) {
        if (
          family === 6 &&
          (!/^[23]/u.test(address) || /^(?:2001:0*:|2002:|3fff:)/iu.test(address))
        ) {
          throw denied;
        }
        assertSafeOutboundUrl(new URL(`https://${family === 6 ? `[${address}]` : address}/`));
      }
    } catch {
      return callback(denied, "");
    }
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
};

async function readBody(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 128 * 1024) throw tooLarge;
    chunks.push(chunk);
  }
  return size === 0 ? null : JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function requestJson(input: ObjectValue, origins: unknown, signal: AbortSignal) {
  const { url, method = "GET", body, bearer } = input;
  if (
    typeof url !== "string" ||
    url.length > 4096 ||
    /[\s\\#]/u.test(url) ||
    (method !== "GET" && method !== "POST") ||
    (method === "GET" && body !== undefined) ||
    (bearer !== undefined && (typeof bearer !== "string" || !/^[!-~]{1,8192}$/u.test(bearer))) ||
    Object.keys(input).some((key) => !["url", "method", "body", "bearer"].includes(key))
  )
    throw invalid;
  let target: URL;
  try {
    target = new URL(url);
    assertSafeOutboundUrl(target);
    if (
      !Array.isArray(origins) ||
      !origins.includes(target.origin) ||
      !/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/u.test(target.origin) ||
      !(
        url === target.origin ||
        url.startsWith(target.origin + "/") ||
        url.startsWith(target.origin + "?")
      )
    )
      throw denied;
  } catch {
    throw denied;
  }
  const data = body === undefined ? undefined : JSON.stringify(body);
  signal.throwIfAborted();
  const response = await requestPluginHttps(
    target,
    publicLookup,
    method,
    {
      accept: "application/json",
      ...(data !== undefined ? { "content-type": "application/json" } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    data,
    signal,
  );
  return { status: response.status, body: await readBody(response) };
}

export function createPluginBroker(
  manager: Pick<ChannelManager, "upsertPluginChannel">,
): PluginBroker {
  return async (message, signal) => {
    const { operation, pluginId, input, channel, origins } = message;
    if (
      !isObject(input) ||
      typeof pluginId !== "string" ||
      Buffer.byteLength(JSON.stringify(input)) > 64 * 1024 ||
      typeof operation !== "string" ||
      !["http.request", "channels.upsert", "channels.exchange"].includes(operation)
    ) {
      return { failure: "invalid_request" };
    }
    let apiKey: unknown;
    let expiresAt: string | undefined;
    if (operation === "channels.upsert") {
      if (Object.keys(input).length !== 1) return { failure: "invalid_request" };
      apiKey = input.apiKey;
    } else {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      try {
        const result = await requestJson(input, origins, deadline);
        if (operation === "http.request") return { result };
        if (result.status < 200 || result.status >= 300 || !isObject(result.body)) throw invalid;
        apiKey = result.body.apiKey;
        const expiry = result.body.expiresAt;
        if (expiry !== undefined) {
          if (typeof expiry !== "string") throw invalid;
          expiresAt = expiry;
        }
      } catch (error) {
        if (error === invalid) return { failure: "invalid_request" };
        if (error === tooLarge) return { failure: "response_too_large" };
        if (error === denied) return { failure: "destination_denied" };
        return { failure: deadline.aborted ? "http_timeout" : "http_failed" };
      }
    }
    if (
      !isObject(channel) ||
      typeof channel.baseUrl !== "string" ||
      !/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}(?:\/[a-zA-Z0-9_-]+)*$/u.test(channel.baseUrl) ||
      !Array.isArray(channel.models) ||
      channel.models.length > 32 ||
      !channel.models.length ||
      !channel.models.every(
        (id) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$/u.test(id),
      ) ||
      typeof apiKey !== "string" ||
      !/^[!-~]{1,8192}$/u.test(apiKey)
    ) {
      return { failure: "invalid_request" };
    }
    try {
      signal.throwIfAborted();
      assertSafeOutboundUrl(new URL(channel.baseUrl));
      const result = await manager.upsertPluginChannel(
        pluginId,
        { baseUrl: channel.baseUrl, models: channel.models },
        apiKey,
        expiresAt,
      );
      return { result };
    } catch {
      return { failure: "channel_failed" };
    }
  };
}
