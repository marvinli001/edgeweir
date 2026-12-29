import type { LogEntry, SimulationInput } from "@edgeweir/contract";
import type { Site } from "@edgeweir/proto";
import {
  mediaType,
  pathExtension,
  type ReplaySample,
  type Unavailable,
} from "@edgeweir/rule-engine";
import { fail } from "../lib/errors";

function normalizedPath(raw: string) {
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    fail("RULE_INVALID", "invalid path encoding");
  }
  if (path.includes("\0")) fail("RULE_INVALID", "invalid path");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) fail("RULE_INVALID", "invalid path");
    } else if (part && part !== ".") parts.push(part);
  }
  return "/" + parts.join("/") + (parts.length && /\/(?:\.{1,2})?$/.test(path) ? "/" : "");
}

export function replaySample(
  input: SimulationInput,
  site: Site,
  log: LogEntry | undefined,
  current: Pick<Site, "logPeer" | "logQuery" | "logHeaders">,
): ReplaySample {
  const values: ReplaySample["values"] = {};
  const unavailable: ReplaySample["unavailable"] = {};
  const prefix = "http.request.headers.";
  const query = "http.request.uri.query",
    path = "http.request.uri.path",
    raw = "http.request.body.raw";
  function put(key: string, value: string | number | boolean | undefined, reason?: Unavailable) {
    if (reason) {
      unavailable[key] = reason;
      delete values[key];
    } else if (value !== undefined) {
      values[key] = value;
      delete unavailable[key];
    }
  }
  function recorded(key: string, value: string, max: number) {
    if (value) put(key, value, Buffer.byteLength(value) >= max ? "truncated" : undefined);
  }
  if (log) {
    put("http.host", log.host);
    put("http.request.method", log.method);
    put("ip.src", log.clientIp);
    put(
      "ip.peer",
      log.peerIp || undefined,
      site.logPeer && current.logPeer ? undefined : "disabled",
    );
    put("http.request.id", log.requestId || undefined);
    put("http.request.scheme", log.scheme || undefined);
    if (log.httpVersion)
      put(
        "http.request.version",
        "HTTP/" + log.httpVersion + (log.httpVersion.includes(".") ? "" : ".0"),
      );
    put("ip.geoip.country", log.country || undefined);
    put("ip.geoip.asnum", log.asn || undefined);
    put("ip.geoip.as_name", log.asName || undefined);
    put("tls.ja4", log.ja4 || undefined, site.protection?.logJa4 ? undefined : "disabled");
    put("http.request.headers", undefined, log.apiSecurity ? "masked" : "disabled");
    if (log.apiSecurity) {
      for (const key of [path, query, prefix + "user-agent", prefix + "referer"])
        put(key, undefined, "masked");
    } else {
      recorded(path, log.path, 2048);
      if (site.logQuery && current.logQuery) recorded(query, log.query, 2048);
      else put(query, undefined, "disabled");
      recorded(prefix + "user-agent", log.userAgent, 512);
      if (log.referer) put(prefix + "referer", undefined, "masked");
      for (const name of site.logHeaders) {
        if (!current.logHeaders.includes(name)) continue;
        const value = log.headers[name];
        put(
          prefix + name,
          value,
          value === undefined
            ? "missing"
            : Buffer.byteLength(value) >= 512
              ? "truncated"
              : undefined,
        );
      }
    }
    // The path in a log is $uri. Percent escapes in $request_uri cannot be recovered.
    put("http.request.uri", undefined, log.apiSecurity ? "masked" : "missing");
  }
  const base = input.source.kind === "synthetic" ? input.source.sample : {};
  const override = input.sampleOverrides;
  const data = { ...base, ...override };
  put("http.host", data.host?.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, ""));
  put("http.request.method", data.method);
  put("http.request.scheme", data.scheme);
  put("http.request.version", data.version);
  put("http.request.id", data.requestId);
  put("http.request.timestamp.sec", data.timestamp);
  put("edge.server_port", data.port);
  put("ip.src", data.ip);
  put("ip.peer", data.peerIp);
  put("tls.ja4", data.ja4);
  put("ip.geoip.country", data.country);
  put("ip.geoip.subdivision", data.subdivision);
  put("ip.geoip.asnum", data.asn);
  put("ip.geoip.as_name", data.asName);
  if (values["http.request.scheme"]) put("ssl", values["http.request.scheme"] === "https");
  if (data.rawPath) put(path, normalizedPath(data.rawPath));
  if (typeof values[path] === "string") put(path + ".extension", pathExtension(values[path]));
  else put(path + ".extension", undefined, unavailable[path]);
  for (const part of [base, override]) {
    if (!part) continue;
    put(query, part.query);
    put(raw, part.body);
    for (const [name, value] of Object.entries(part.headers ?? {})) put(prefix + name, value);
    for (const [key, reason] of Object.entries(part.unavailable ?? {})) put(key, undefined, reason);
  }
  if (data.rawPath && typeof values[query] === "string") {
    const uri = data.rawPath + (values[query] ? "?" + values[query] : "");
    put("http.request.uri", uri);
    if (values["http.host"] && values["http.request.scheme"])
      put(
        "http.request.full_uri",
        values["http.request.scheme"] + "://" + values["http.host"] + uri,
      );
  }
  for (const [key, name] of [
    ["http.user_agent", "user-agent"],
    ["http.referer", "referer"],
  ] as const)
    put(
      key,
      values[prefix + name],
      unavailable[prefix + name] ??
        (values[prefix + name] === undefined ? unavailable["http.request.headers"] : undefined),
    );
  for (const name of site.authIdentityHeaders) put(prefix + name, undefined, "masked");
  if (typeof values[raw] === "string") {
    const size = Buffer.byteLength(values[raw]);
    put("http.request.body.size", size);
    if (size > (site.rulesBodyLimit || 65536)) put(raw, undefined, "truncated");
    put("http.request.body.truncated", !!unavailable[raw]);
  } else if (unavailable[raw] === "truncated") put("http.request.body.truncated", true);
  if (data.response) {
    put("http.response.code", data.response.status);
    put("http.response.cache_status", data.response.cacheStatus);
    for (const [name, value] of Object.entries(data.response.headers ?? {})) {
      const key = "http.response.headers." + name;
      if (!unavailable[key]) put(key, value);
      if (name === "content-type")
        put("http.response.content_type.media_type", mediaType(value), unavailable[key]);
    }
  }
  return { values, unavailable };
}
