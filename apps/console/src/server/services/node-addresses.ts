import { createHash, randomUUID } from "node:crypto";
import {
  backupLevel,
  forbiddenOriginRange,
  formatIp,
  MAX_ADDRESSES_PER_NODE,
  parseIp,
  SUPPORTED_MAX_BACKUP_LEVEL,
  schedulingLevels,
  unicastAddress,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, eq, gt, inArray } from "drizzle-orm";
import { isOnline } from "../lib/node-online";
import type { Executor, Tx } from "./revisions";

type NodeIpRow = typeof schema.nodeIp.$inferSelect;

/** An address DNS and probes use for a node, with its level (0 primary, positive backups). */
export interface SchedulingAddress {
  address: string;
  level: number;
  source: "reported" | "configured";
}

export const addressPolicyKey = (clusterId: string) => `cluster.addresses.${clusterId}`;

export async function readAddressPolicy(db: Executor, clusterId: string) {
  const [row] = await db
    .select({ value: schema.systemSetting.value })
    .from(schema.systemSetting)
    .where(eq(schema.systemSetting.key, addressPolicyKey(clusterId)));
  return {
    maxBackupLevel: row ? backupLevel.parse(row.value.maxBackupLevel) : 2,
    addressPolicyVersion: row ? String(row.value.version) : clusterId,
    maxAddressesPerNode: MAX_ADDRESSES_PER_NODE,
    supportedMaxBackupLevel: SUPPORTED_MAX_BACKUP_LEVEL,
  };
}

export async function writeAddressPolicy(tx: Tx, clusterId: string, level: number) {
  const value = { maxBackupLevel: backupLevel.parse(level), version: randomUUID() };
  await tx
    .insert(schema.systemSetting)
    .values({ key: addressPolicyKey(clusterId), value })
    .onConflictDoUpdate({ target: schema.systemSetting.key, set: { value } });
}

export function addressesVersion(id: string, version: string, rows: readonly NodeIpRow[]) {
  const configured = rows.filter((r) => r.source === "configured");
  const entries = configured.length
    ? configured.map((r) => [r.id, r.address, r.level]).sort()
    : schedulingAddressesOf(rows).map((r) => [r.source, r.address]);
  return createHash("sha256")
    .update(JSON.stringify([id, version, entries]))
    .digest("hex");
}

/** Lines and backup actions can depend on a node, but never pin a numeric level. */
export async function addressReferences(db: Executor, clusterId: string) {
  const rows = await db
    .select({
      nodeId: schema.node.id,
      node: schema.node.name,
      groupId: schema.node.nodeGroupId,
      level: schema.nodeIp.level,
      address: schema.nodeIp.address,
    })
    .from(schema.nodeIp)
    .innerJoin(schema.node, eq(schema.node.id, schema.nodeIp.nodeId))
    .where(
      and(
        eq(schema.node.clusterId, clusterId),
        eq(schema.nodeIp.source, "configured"),
        gt(schema.nodeIp.level, 0),
      ),
    )
    .orderBy(schema.node.name, schema.nodeIp.level, schema.nodeIp.address);
  if (!rows.length) return [];
  const [binding] = await db
    .select({ lines: schema.dnsBinding.lines })
    .from(schema.dnsBinding)
    .where(eq(schema.dnsBinding.clusterId, clusterId));
  const rules = await db
    .select({ name: schema.schedulingRule.name, line: schema.schedulingRule.lineName })
    .from(schema.schedulingRule)
    .where(
      and(
        eq(schema.schedulingRule.clusterId, clusterId),
        eq(schema.schedulingRule.action, "backup_ip"),
      ),
    );
  return rows.map(({ groupId, ...row }) => {
    const lines = (binding?.lines ?? [])
      .filter(
        (l) => groupId && (l.nodeGroupId === groupId || l.backupNodeGroupIds?.includes(groupId)),
      )
      .map((l) => l.name);
    return {
      ...row,
      lines,
      rules: rules.filter((r) => !r.line || lines.includes(r.line)).map((r) => r.name),
    };
  });
}

/**
 * A node's scheduling addresses from its node_ip rows: the configured ones
 * (the operator's explicit choice, any unicast address including private
 * ranges) when there are any, otherwise the public addresses the node
 * reports, all at level 0.
 */
export function schedulingAddressesOf(rows: readonly NodeIpRow[]): SchedulingAddress[] {
  const configured = rows.filter((r) => r.source === "configured");
  const picked = configured.length
    ? configured.flatMap((r) => {
        const address = unicastAddress(r.address);
        return address
          ? [
              {
                address,
                level: r.level,
                source: "configured" as const,
              },
            ]
          : [];
      })
    : rows
        .filter((r) => r.source !== "configured" && forbiddenOriginRange(r.address, []) === null)
        .flatMap((r) => {
          const ip = parseIp(r.address);
          return ip ? [{ address: formatIp(ip), level: 0, source: "reported" as const }] : [];
        });
  const seen = new Set<string>();
  return picked
    .filter((a) => !seen.has(a.address) && seen.add(a.address))
    .sort(
      (a, b) => a.level - b.level || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
    );
}

/**
 * The public address a node is placed by on the map
 * (ReportStatusResponse.locate_address): its first public scheduling
 * address (IPv4 first within a configured level), else its public connection source.
 */
export function locateAddressOf(rows: readonly NodeIpRow[], remoteAddress: string | null): string {
  const isPublic = (address: string) => forbiddenOriginRange(address, []) === null;
  const configured = schedulingAddressesOf(rows).filter(
    (a) => a.source === "configured" && isPublic(a.address),
  );
  let remote = remoteAddress ? parseIp(remoteAddress) : null;
  if (
    remote?.version === 6 &&
    remote.bytes.slice(0, 10).every((b) => b === 0) &&
    remote.bytes[10] === 255 &&
    remote.bytes[11] === 255
  )
    remote = { version: 4, bytes: remote.bytes.slice(12) };
  const observed = remote && isPublic(formatIp(remote)) ? formatIp(remote) : "";
  const family = (address: string) => Number(address.includes(":"));
  configured.sort((a, b) => a.level - b.level || family(a.address) - family(b.address));
  if (configured[0]) return configured[0].address;
  const scheduling = schedulingAddressesOf(rows.filter((a) => a.source !== "configured"));
  return (
    scheduling.find((a) => family(a.address) === 0)?.address ||
    (observed && family(observed) === 0 ? observed : "") ||
    scheduling[0]?.address ||
    observed
  );
}

export function effectiveAddresses(
  addresses: readonly SchedulingAddress[],
  down: ReadonlySet<string>,
  advance = false,
): { level: number; addresses: string[] } {
  const levels = schedulingLevels(
    addresses.map((a) => ({ ...a, reachable: !down.has(a.address) })),
    advance,
  );
  const selected = addresses.filter(
    (a) => !down.has(a.address) && a.level === (a.address.includes(":") ? levels.AAAA : levels.A),
  );
  return {
    level: selected[0]?.level ?? addresses[0]?.level ?? 0,
    addresses: selected.map((a) => a.address),
  };
}

/** node_ip rows of the nodes, by node id. */
export async function nodeIpRows(db: Executor, nodeIds: readonly string[]) {
  const rows = nodeIds.length
    ? await db
        .select()
        .from(schema.nodeIp)
        .where(inArray(schema.nodeIp.nodeId, [...nodeIds]))
    : [];
  const byNode = new Map<string, NodeIpRow[]>();
  for (const row of rows) byNode.set(row.nodeId, [...(byNode.get(row.nodeId) ?? []), row]);
  return byNode;
}

/** Addresses the probes count as down, by node id. */
export async function downAddresses(db: Executor, nodeIds: readonly string[]) {
  const rows = nodeIds.length
    ? await db
        .select({
          nodeId: schema.nodeAddressState.nodeId,
          address: schema.nodeAddressState.address,
        })
        .from(schema.nodeAddressState)
        .where(
          and(
            inArray(schema.nodeAddressState.nodeId, [...nodeIds]),
            eq(schema.nodeAddressState.down, true),
          ),
        )
    : [];
  const byNode = new Map<string, Set<string>>();
  for (const row of rows)
    byNode.set(row.nodeId, (byNode.get(row.nodeId) ?? new Set()).add(row.address));
  return byNode;
}

/**
 * A cluster's edge addresses. `primary`: the level 0 scheduling addresses
 * of its online active nodes, IPv4 first (what A and AAAA records of its
 * sites point to). `known`: every address of its active nodes, configured
 * or reported public, that a name may resolve to and still reach a node.
 */
export async function clusterEdgeAddresses(
  db: Executor,
  clusterId: string,
  now = Date.now(),
): Promise<{ primary: string[]; known: Set<string> }> {
  const nodes = await db
    .select({ id: schema.node.id, lastSeenAt: schema.node.lastSeenAt })
    .from(schema.node)
    .where(and(eq(schema.node.clusterId, clusterId), eq(schema.node.status, "active")));
  const ips = await nodeIpRows(
    db,
    nodes.map((n) => n.id),
  );
  const primary = new Set<string>();
  const known = new Set<string>();
  for (const node of nodes) {
    const rows = ips.get(node.id) ?? [];
    if (isOnline(node.lastSeenAt, now))
      for (const a of schedulingAddressesOf(rows)) if (a.level === 0) primary.add(a.address);
    for (const group of [
      rows.filter((r) => r.source === "configured"),
      rows.filter((r) => r.source !== "configured"),
    ])
      for (const a of schedulingAddressesOf(group)) known.add(a.address);
  }
  const v6 = (address: string) => address.includes(":");
  return {
    primary: [...primary].sort(
      (a, b) => Number(v6(a)) - Number(v6(b)) || (a < b ? -1 : a > b ? 1 : 0),
    ),
    known,
  };
}
