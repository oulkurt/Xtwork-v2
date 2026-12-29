import { describe, expect, it } from "vite-plus/test";
import {
  buildTeamInviteLink,
  isLanAddressUrl,
  isSafeLanHintUrl,
  orderTeamCandidateUrls,
  parseTeamInviteInput,
} from "./xtworkTeam.ts";

function resolveSeed(fallback: number): number {
  const raw = process.env.XTWORK_PROP_SEED;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  return fallback >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function randomCode(rng: () => number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
  const len = 6 + Math.floor(rng() * 24);
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += alphabet[Math.floor(rng() * alphabet.length)]!;
  }
  return out;
}

function randomSafeLanUrl(rng: () => number): string {
  const port = 1024 + Math.floor(rng() * 50000);
  const kind = Math.floor(rng() * 5);
  if (kind === 0) return `http://192.168.${Math.floor(rng() * 255)}.${1 + Math.floor(rng() * 254)}:${port}`;
  if (kind === 1) return `http://10.${Math.floor(rng() * 255)}.${Math.floor(rng() * 255)}.${1 + Math.floor(rng() * 254)}:${port}`;
  if (kind === 2) return `http://172.${16 + Math.floor(rng() * 16)}.${Math.floor(rng() * 255)}.${1 + Math.floor(rng() * 254)}:${port}`;
  if (kind === 3) return `http://100.${64 + Math.floor(rng() * 64)}.${Math.floor(rng() * 255)}.${1 + Math.floor(rng() * 254)}:${port}`;
  return `http://[fd${(Math.floor(rng() * 256)).toString(16).padStart(2, "0")}::${1 + Math.floor(rng() * 999)}]:${port}`;
}

describe("xtworkTeam invite & URL ordering property tests", () => {
  it("property: buildTeamInviteLink and parseTeamInviteInput round-trip with zero query leakage", () => {
    const seed = resolveSeed(0x64001);
    const rng = mulberry32(seed);

    for (let iter = 0; iter < 300; iter += 1) {
      const code = randomCode(rng);
      const lanCount = Math.floor(rng() * 3);
      const lanUrls: string[] = [];
      for (let i = 0; i < lanCount; i += 1) {
        lanUrls.push(randomSafeLanUrl(rng));
      }
      const hasRelay = lanCount === 0 || rng() < 0.7;
      const relayUrl = hasRelay ? `https://relay.skykale.cn/c/r2_${iter.toString(16).padStart(32, "a")}` : null;

      const link = buildTeamInviteLink({ code, lanUrls, relayUrl });
      expect(new URL(link).search, `seed=${seed} iter=${iter} leaked query string`).toBe("");

      const parsed = parseTeamInviteInput(link);
      expect(parsed, `seed=${seed} iter=${iter} failed to parse ${link}`).not.toBeNull();
      expect(parsed!.code, `seed=${seed} iter=${iter} code mismatch`).toBe(code);
      const expected = orderTeamCandidateUrls([...lanUrls, ...(relayUrl ? [relayUrl] : [])]);
      expect(parsed!.urls, `seed=${seed} iter=${iter} urls mismatch`).toEqual(expected);
    }
  });

  it("property: fragment and query LAN hints reject loopback, metadata, and non-LAN public hosts", () => {
    const seed = resolveSeed(0x64002);
    const rng = mulberry32(seed);
    const unsafeHosts = [
      "127.0.0.1:9222",
      "127.42.0.1:8080",
      "localhost:3000",
      "[::1]:23111",
      "169.254.169.254:80",
      "[fe80::1]:23111",
      "[::ffff:192.168.1.1]:23111",
      "0.0.0.0:9000",
      "evil.attacker.com:8080",
      "8.8.8.8:443",
      "192.168.1.1.evil.com:23111",
      "10.0.0.1.attacker.test:23111",
      "172.16.0.1.example.com:23111",
      "100.64.0.1.example.com:23111",
      "host.local.evil.com:23111",
    ];

    for (const host of unsafeHosts) {
      expect(isSafeLanHintUrl(`http://${host}`), `unsafe host accepted as hint: ${host}`).toBe(false);
    }
    for (const spoofedDomain of [
      "http://192.168.1.1.evil.com:23111",
      "http://10.0.0.1.attacker.test:23111",
      "http://172.16.0.1.example.com:23111",
      "http://100.64.0.1.example.com:23111",
      "http://host.local.evil.com:23111",
    ]) {
      expect(isLanAddressUrl(spoofedDomain), `spoofed domain classified as LAN: ${spoofedDomain}`).toBe(false);
    }

    for (let iter = 0; iter < 300; iter += 1) {
      const code = randomCode(rng);
      const relay = `https://relay.skykale.cn/c/r2_${iter.toString(16).padStart(32, "b")}`;
      const bad1 = pick(rng, unsafeHosts);
      const bad2 = pick(rng, unsafeHosts);
      const includeSafe = rng() < 0.5;
      const safeUrl = includeSafe ? randomSafeLanUrl(rng) : null;
      const safeHost = safeUrl ? new URL(safeUrl).host : null;

      const hintParts = [bad1, ...(safeHost ? [safeHost] : []), bad2];
      const fragParsed = parseTeamInviteInput(`${relay}#${code},${hintParts.join(",")}`);
      expect(fragParsed, `seed=${seed} iter=${iter} failed parse`).not.toBeNull();
      expect(fragParsed!.code).toBe(code);
      expect(
        fragParsed!.urls.every((u) => u === relay || isSafeLanHintUrl(u)),
        `seed=${seed} iter=${iter} unsafe fragment hint survived: ${JSON.stringify(fragParsed!.urls)}`,
      ).toBe(true);
      expect(fragParsed!.urls).toEqual(safeUrl ? [safeUrl, relay] : [relay]);

      const queryParsed = parseTeamInviteInput(
        `${relay}/invite?code=${code}&lan=${encodeURIComponent(`http://${bad1},${safeUrl ?? ""}`)}`,
      );
      expect(queryParsed, `seed=${seed} iter=${iter} failed query parse`).not.toBeNull();
      expect(queryParsed!.urls).toEqual(safeUrl ? [safeUrl, relay] : [relay]);
    }
  });

  it("property: orderTeamCandidateUrls is idempotent, deduplicating, and orders LAN strictly before remote", () => {
    const seed = resolveSeed(0x64003);
    const rng = mulberry32(seed);

    for (let iter = 0; iter < 300; iter += 1) {
      const urls: string[] = [];
      const count = 1 + Math.floor(rng() * 8);
      for (let i = 0; i < count; i += 1) {
        const k = Math.floor(rng() * 4);
        if (k === 0) urls.push(randomSafeLanUrl(rng));
        else if (k === 1) urls.push(`https://relay-${i}.example.com/c/r2_${i}`);
        else if (k === 2) urls.push(`http://192.168.1.5:23111/c/room_${i}`);
        else if (urls.length > 0) urls.push(urls[0]! + "/");
      }
      const once = orderTeamCandidateUrls(urls);
      const twice = orderTeamCandidateUrls(once);
      expect(twice, `seed=${seed} iter=${iter} not idempotent`).toEqual(once);
      expect(new Set(once).size, `seed=${seed} iter=${iter} duplicate entries`).toBe(once.length);

      let seenRemote = false;
      for (const u of once) {
        const isLan = isLanAddressUrl(u);
        if (/^\/c\/[^/]+/u.test(new URL(u).pathname)) {
          expect(isLan, `seed=${seed} iter=${iter} /c/ path treated as LAN: ${u}`).toBe(false);
        }
        if (!isLan) seenRemote = true;
        if (seenRemote && isLan) {
          throw new Error(`seed=${seed} iter=${iter} LAN URL ${u} appeared after remote in ${JSON.stringify(once)}`);
        }
      }
    }
  });

  it("property: generic non-root URLs and non-LAN query params never hijack invites", () => {
    const seed = resolveSeed(0x64004);
    const rng = mulberry32(seed);
    const paths = ["/guide", "/oauth", "/docs/getting-started", "/v1/callback", "/articles/123"];
    const words = ["tomorrow", "welcome", "pleaseCheck", "reviewNow", "documentation"];

    for (let iter = 0; iter < 250; iter += 1) {
      const p = pick(rng, paths);
      const w = pick(rng, words);
      const genericDoc = `Check https://docs.example.com${p} ${w}`;
      expect(
        parseTeamInviteInput(genericDoc),
        `seed=${seed} iter=${iter} generic URL parsed as invite: ${genericDoc}`,
      ).toBeNull();

      const relay = `https://relay.skykale.cn/c/r2_${iter.toString(16).padStart(32, "c")}`;
      const code = randomCode(rng);
      const oauthDecoy = `See https://auth.example.com${p}?code=oauth12345&lan=zh then join ${relay}#${code}`;
      const parsed = parseTeamInviteInput(oauthDecoy);
      expect(parsed, `seed=${seed} iter=${iter} failed with decoy`).toEqual({ code, urls: [relay] });
    }
  });
});
