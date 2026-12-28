import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { connect } from "node:tls";
import {
  type DiagnosticCheck,
  type DiagnosticInput,
  type DiagnosticPlan,
  forbiddenOriginRange,
  formatIp,
  parseIp,
} from "@edgeweir/contract";
import type { AppContext } from "../lib/context";
import { outboundAddress } from "../lib/outbound";
import { loadOriginAllowList } from "./origin-allow-list";

const actions = {
  domain: "domains",
  dns: "domains",
  node: "clusters",
  tls: "https",
  origin: "origins",
  cache: "cache",
  protection: "logs",
  probe: "logs",
} as const;
export function evidence(
  name: DiagnosticCheck["name"],
  state: DiagnosticCheck["state"],
  reason: string,
  source: string,
  observed = "",
  expected = "",
  observedAt = new Date().toISOString(),
): DiagnosticCheck {
  return {
    name,
    state,
    reason,
    source,
    observed,
    expected,
    observedAt,
    revision: null,
    nextAction: actions[name],
  };
}

const canonical = (value: string) => {
  const ip = parseIp(value);
  return ip ? formatIp(ip) : value;
};

async function records<T>(operation: Promise<T[]>): Promise<T[] | null> {
  try {
    return await operation;
  } catch (error) {
    return ["ENODATA", "ENOTFOUND"].includes((error as NodeJS.ErrnoException).code ?? "")
      ? []
      : null;
  }
}

// Query the closest zone directly. Never let an NS record select a private resolver.
async function authority(recursive: Resolver, host: string, signal: AbortSignal) {
  const labels = host.split(".");
  while (labels.length >= 2) {
    signal.throwIfAborted();
    const servers = await records(recursive.resolveNs(labels.join(".")));
    if (!servers) return;
    if (servers.length) {
      const ns = servers[0];
      if (!ns) return;
      const ips = await Promise.all([
        records(recursive.resolve4(ns)),
        records(recursive.resolve6(ns)),
      ]);
      const address = ips.flatMap((a) => a ?? []).find((a) => !forbiddenOriginRange(a, []));
      if (!address) return;
      const resolver = new Resolver({ timeout: 900, tries: 1 });
      resolver.setServers([address]);
      signal.addEventListener("abort", () => resolver.cancel(), { once: true });
      return resolver;
    }
    labels.shift();
  }
}

export async function dnsEvidence(
  input: DiagnosticInput,
  addresses: string[],
  signal: AbortSignal,
  emit: (check: DiagnosticCheck) => void,
) {
  const recursive = new Resolver({ timeout: 900, tries: 1 });
  signal.addEventListener("abort", () => recursive.cancel(), { once: true });
  const answers = new Map<string, string>();
  async function inspect(direct: boolean) {
    let host = input.host;
    const source = direct ? "authority" : "recursive";
    const chain: string[] = [];
    for (let depth = 0; depth < 8; depth++) {
      signal.throwIfAborted();
      const resolver = direct ? await authority(recursive, host, signal) : recursive;
      signal.throwIfAborted();
      if (!resolver) {
        emit(evidence("dns", "unknown", "NO_AUTHORITY", source));
        return;
      }
      const aliases = await records(resolver.resolveCname(host));
      signal.throwIfAborted();
      if (!aliases) emit(evidence("dns", "unknown", "DNS_LOOKUP", source, "CNAME"));
      const alias = aliases?.[0]?.toLowerCase().replace(/\.$/, "");
      if (!alias) {
        await Promise.all(
          [...new Set(input.families)].map(async (family) => {
            const v4 = family === "ipv4";
            const type = v4 ? "A" : "AAAA";
            const expected = addresses.filter((a) => a.includes(":") !== v4).map(canonical);
            const rows = await records(
              v4 ? resolver.resolve4(host, { ttl: true }) : resolver.resolve6(host, { ttl: true }),
            );
            const found = rows?.map((row) => canonical(row.address)).sort();
            const mismatch = found?.some((a) => !expected.includes(a));
            const observed = [
              ...chain,
              ...(rows ?? []).map((r) => `${r.address} TTL=${r.ttl}`),
            ].join(" → ");
            const state =
              !rows || !addresses.length
                ? "unknown"
                : mismatch
                  ? "failed"
                  : !rows.length
                    ? expected.length
                      ? "warning"
                      : "skipped"
                    : "passed";
            emit(evidence("dns", state, type, source, observed, expected.join(", ")));
            if (found) {
              const signature = [...chain, ...found].join(",");
              const other = answers.get(type);
              if (other !== undefined && other !== signature)
                emit(
                  evidence(
                    "dns",
                    "failed",
                    "DNS_MISMATCH",
                    type,
                    direct ? other : signature,
                    direct ? signature : other,
                  ),
                );
              answers.set(type, signature);
            }
          }),
        );
        return;
      }
      if (chain.includes(alias) || alias === input.host) {
        emit(evidence("dns", "failed", "CNAME_LOOP", source, alias));
        return;
      }
      chain.push(alias);
      host = alias;
    }
    emit(evidence("dns", "unknown", "CNAME_LIMIT", source));
  }
  await Promise.all([inspect(false), inspect(true)]);
}

export async function probeEdge(
  app: AppContext,
  host: string,
  plan: DiagnosticPlan,
  address: string,
  fingerprints: string[],
  signal: AbortSignal,
  emit: (check: DiagnosticCheck) => void,
  permitted: () => Promise<boolean>,
) {
  if (!plan.port) return;
  const allowed = await loadOriginAllowList(app.db);
  const pinned = await outboundAddress(app, address);
  if (forbiddenOriginRange(pinned.address, allowed) || !(await permitted())) {
    emit(evidence("tls", "skipped", "REFUSED", address));
    return;
  }
  signal.throwIfAborted();
  const start = Date.now();
  const socket = connect({
    host: pinned.address,
    port: plan.port,
    servername: host,
    rejectUnauthorized: false,
  });
  const stop = () => socket.destroy();
  signal.addEventListener("abort", stop, { once: true });
  let connected = 0;
  socket.once("connect", () => {
    connected = Date.now() - start;
  });
  // Inspect invalid certificates too. No HTTP bytes until peer, chain, SNI and binding all agree.
  socket.on("error", () => socket.destroy());
  let phase: "tls" | "probe" = "tls";
  try {
    await once(socket, "secureConnect", { signal });
    const handshake = Date.now() - start;
    const remote = socket.remoteAddress;
    if (
      !remote ||
      canonical(remote) !== canonical(pinned.address) ||
      forbiddenOriginRange(remote, await loadOriginAllowList(app.db)) ||
      (await outboundAddress(app, remote)).address !== remote
    )
      throw new Error("peer");
    const cert = socket.getPeerX509Certificate();
    if (!cert) throw new Error("certificate");
    const matches = fingerprints.includes(cert.fingerprint256);
    const trusted = socket.authorized && !!cert.checkHost(host);
    const info = [
      cert.fingerprint256,
      cert.validTo,
      `${connected}ms`,
      `${handshake - connected}ms`,
    ].join(" · ");
    emit(
      evidence(
        "tls",
        trusted ? "passed" : "failed",
        !cert.checkHost(host) ? "SAN_MISMATCH" : trusted ? "CHAIN_OK" : "CHAIN_ERROR",
        address,
        info,
      ),
    );
    emit(
      evidence(
        "tls",
        matches ? "passed" : "failed",
        matches ? "CERT_MATCH" : "CERT_NOT_APPLIED",
        address,
        cert.fingerprint256,
        fingerprints.join(", "),
      ),
    );
    if (!plan.path || !trusted || !matches || !(await permitted())) {
      emit(evidence("probe", "skipped", "NO_HTTP", address));
      return;
    }
    phase = "probe";
    signal.throwIfAborted();
    socket.write(
      `HEAD ${plan.path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Edgeweir-Diagnostic/1\r\nConnection: close\r\n\r\n`,
    );
    let header = "";
    let firstByte = 0;
    for await (const chunk of socket) {
      firstByte ||= Date.now() - start;
      header += chunk.toString("latin1");
      if (header.length > 16384) throw new Error("headers");
      if (header.includes("\r\n\r\n")) break;
    }
    if (!header.includes("\r\n\r\n")) throw new Error("truncated");
    const lines = header.split("\r\n\r\n")[0] ?? "";
    const status = Number(/^HTTP\/1\.[01] (\d{3})\b/.exec(lines)?.[1]);
    if (!status) throw new Error("response");
    const requestId = /^x-request-id:[ \t]*([a-z0-9_-]{1,128})\r?$/im.exec(lines)?.[1] ?? "";
    emit(
      evidence(
        "probe",
        status >= 400 ? "failed" : status >= 300 ? "warning" : "passed",
        "HTTP",
        address,
        [status, `${firstByte}ms`, requestId].join(" "),
      ),
    );
  } catch {
    emit(
      evidence(
        phase,
        signal.aborted ? "unknown" : "failed",
        signal.aborted ? "TIMEOUT" : "CONNECT_ERROR",
        address,
      ),
    );
  } finally {
    signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}
