import { updateHttps, uploadCertificate } from "../../src/server/services/certificates";
import { saveNodeTrafficLimit } from "../../src/server/services/node-traffic-limit";
import "reflect-metadata";
import { once } from "node:events";
import http2 from "node:http2";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { compressionGzip, createConnectTransport } from "@connectrpc/connect-node";
import {
  type CacheTaskCreateInput,
  cacheTaskCreateInput,
  JA3_FEATURE,
  NODE_DEBUG_LOGS_FEATURE,
  NODE_DECOMMISSION_FEATURE,
  NODE_LOGS_FEATURE,
  STREAM_POLICIES_FEATURE,
  siteCreateInput,
  tlsSettings,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import {
  ApplyState,
  DeviceVariant,
  NodeLogLevel,
  NodeLogSource,
  NodeService,
  OriginHealthSource,
  PurgeType,
  TaskState,
  WatchEvent,
} from "@edgeweir/proto";
import * as x509 from "@peculiar/x509";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import { type NodeChannel, startNodeChannel } from "../../src/server/node-channel/server";
import { MAX_WATCH_STREAMS } from "../../src/server/node-channel/service";
import { createAccessKey } from "../../src/server/services/access-keys";
import { configureLogs, logsCsv, queryLogs } from "../../src/server/services/access-logs";
import { createCacheTask, getCacheTask } from "../../src/server/services/cache-tasks";
import { createClusterTx } from "../../src/server/services/clusters";
import { createEnrollmentToken } from "../../src/server/services/enrollment";
import { getDebugLog, pullDebugLogs } from "../../src/server/services/node-debug-logs";
import {
  cancelDecommission,
  requestDecommission,
} from "../../src/server/services/node-decommission";
import { listNodeLogs } from "../../src/server/services/node-logs";
import {
  deleteNode,
  listNodes,
  normalizeSerial,
  setNodeStatus,
} from "../../src/server/services/nodes";
import { siteOriginHealth } from "../../src/server/services/origin-health";
import { latestRevision } from "../../src/server/services/revisions";
import { saveRules } from "../../src/server/services/rules";
import { createSite } from "../../src/server/services/sites";
import { statsDimensions } from "../../src/server/services/stats-dimensions";
import { rollupTraffic } from "../../src/server/services/stats-rollup";
import { createTestContext, seedOperator } from "./helpers";
import { nodeKeyAndCsr } from "./node-csr";

const actor = { type: "user" as const, id: "user_admin" };

/** Every agent reports tls-v1, which a configuration with a site requires. */
const AGENT_FEATURES = ["tls-v1"];

describe("node channel", async () => {
  const { ctx, client: pglite } = await createTestContext();
  let channel: NodeChannel;
  let baseUrl: string;
  let clusterId: string;

  /** Sends gzip-compressed requests, which the server inflates. */
  const gzip = { sendCompression: compressionGzip, compressMinBytes: 1 };
  const anonymous = (extra: Partial<typeof gzip> = {}) =>
    createClient(
      NodeService,
      createConnectTransport({
        baseUrl,
        httpVersion: "2",
        nodeOptions: { ca: ctx.nodeCa.certificatePem, servername: "localhost" },
        ...extra,
      }),
    );

  /** Enrolls a node of the default cluster and returns its mTLS client. */
  const enroll = async (
    nodeName: string,
    extra: Partial<typeof gzip> = {},
    supportedFeatures = AGENT_FEATURES,
    targetCluster = clusterId,
  ) => {
    const token = await createEnrollmentToken(
      ctx.db,
      { clusterId: targetCluster, nodeName, ttlMinutes: 10 },
      {
        actor,
        consoleUrl: ctx.env.EDGEWEIR_PUBLIC_URL,
        serverUrl: ctx.env.nodeApiUrl,
        caSha256: ctx.nodeCa.fingerprintSha256,
      },
    );
    const { csrPem, keyPem } = await nodeKeyAndCsr();
    const enrolled = await anonymous().enroll({
      token: token.token,
      csrPem,
      info: { supportedFeatures },
    });
    const mtls = createClient(
      NodeService,
      createConnectTransport({
        baseUrl,
        httpVersion: "2",
        nodeOptions: {
          ca: enrolled.caCertificatePem,
          cert: enrolled.certificatePem,
          key: keyPem,
          servername: "localhost",
        },
        ...extra,
      }),
    );
    return { nodeId: enrolled.nodeId, mtls };
  };
  const demoSite = (name: string, origins: { address: string }[] = [{ address: "whoami" }]) =>
    createSite(ctx.db, siteCreateInput.parse({ name, domains: [`${name}.test`], origins }), {
      actor,
      masterKey: ctx.masterKey,
    });

  beforeAll(async () => {
    await seedOperator(ctx.db);
    const cluster = await ctx.db.transaction((tx) =>
      createClusterTx(tx, { name: "default", description: "" }, actor),
    );
    clusterId = cluster.id;
    channel = await startNodeChannel(ctx);
    const address = channel.server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    baseUrl = `https://localhost:${address.port}`;
  });

  afterAll(async () => {
    await channel.close();
    await pglite.close();
  });

  it("enrolls with a one-time token, then requires mTLS for everything else", async () => {
    const token = await createEnrollmentToken(
      ctx.db,
      { clusterId, nodeName: "edge-1", ttlMinutes: 10 },
      {
        actor,
        consoleUrl: ctx.env.EDGEWEIR_PUBLIC_URL,
        serverUrl: ctx.env.nodeApiUrl,
        caSha256: ctx.nodeCa.fingerprintSha256,
      },
    );
    expect(token.installCommand).toContain(`--ca-sha256 ${ctx.nodeCa.fingerprintSha256}`);
    expect(token.installCommand).toContain("sh <<'EDGEWEIR_INSTALL'");
    expect(token.installCommand).toContain(`\n${token.token}\nEDGEWEIR_ENROLLMENT_TOKEN`);
    expect(token.installCommand).toContain('--token-file "$d/token"');
    expect(token.installCommand).not.toContain("--preserve-env");
    expect(token.installCommand).not.toContain("export EDGEWEIR_TOKEN");

    // Only the hash is stored.
    const rows = await ctx.db.select().from(schema.enrollmentToken);
    expect(rows[0]?.tokenHash).not.toBe(token.token);
    expect(JSON.stringify(rows)).not.toContain(token.token);

    const { csrPem, keyPem } = await nodeKeyAndCsr();
    const enrolled = await anonymous().enroll({
      token: token.token,
      csrPem,
      info: {
        hostname: "edge-host",
        agentVersion: "test",
        ipAddresses: ["192.0.2.10"],
        supportedFeatures: AGENT_FEATURES,
      },
    });
    expect(enrolled.nodeName).toBe("edge-1");
    expect(enrolled.caCertificatePem.trim()).toBe(ctx.nodeCa.certificatePem.trim());
    const cert = new x509.X509Certificate(enrolled.certificatePem);
    expect(cert.subject).toContain(`CN=${enrolled.nodeId}`);

    // Token reuse is rejected.
    const again = await nodeKeyAndCsr();
    await expect(
      anonymous().enroll({ token: token.token, csrPem: again.csrPem }),
    ).rejects.toMatchObject({ code: Code.PermissionDenied });

    // Without a client certificate every other RPC is refused.
    const err = await anonymous()
      .getConfig({})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.Unauthenticated);

    // With the issued certificate (mTLS) the node can talk to the console.
    const mtls = createClient(
      NodeService,
      createConnectTransport({
        baseUrl,
        httpVersion: "2",
        nodeOptions: {
          ca: enrolled.caCertificatePem,
          cert: enrolled.certificatePem,
          key: keyPem,
          servername: "localhost",
        },
      }),
    );
    const first = await mtls.getConfig({});
    expect(first.payload.case).toBe("snapshot");
    const snap = first.payload.case === "snapshot" ? first.payload.value : undefined;
    expect(snap?.revision).toBe(1n);
    expect(snap?.sites).toHaveLength(0);

    // Watch: first message is the latest revision.
    const abort = new AbortController();
    const stream = mtls.watchConfig({ knownRevision: 1n }, { signal: abort.signal });
    const iterator = stream[Symbol.asyncIterator]();
    const hello = await iterator.next();
    expect(hello.value?.event).toBe(WatchEvent.REVISION);
    expect(hello.value?.latestRevision).toBe(1n);

    // Creating a site publishes revision 2 and notifies the stream.
    const { site, revision } = await createSite(
      ctx.db,
      siteCreateInput.parse({
        name: "demo",
        domains: ["demo.test"],
        origins: [
          { address: "whoami", port: 80, scheme: "http", weight: 1, backup: false, hostHeader: "" },
        ],
        cacheRules: [
          {
            priority: 10,
            pathPrefixes: ["/"],
            extensions: [],
            action: "cache",
            edgeTtlSeconds: 60,
            originCacheControl: "override",
          },
        ],
      }),
      { actor, masterKey: ctx.masterKey },
    );
    expect(revision.revision).toBe(2);
    ctx.events.emitLocal({ clusterId, revision: 2, contentHash: revision.contentHash });
    const notified = await iterator.next();
    expect(notified.value?.latestRevision).toBe(2n);
    expect(notified.value?.contentHash).toBe(revision.contentHash);
    abort.abort();

    // A node holds at most MAX_WATCH_STREAMS watches: a new one ends the oldest.
    const watchAborts = [0, 1, 2].map(() => new AbortController());
    const watches = watchAborts.map((a) =>
      mtls.watchConfig({ knownRevision: 2n }, { signal: a.signal })[Symbol.asyncIterator](),
    );
    for (const w of watches) expect((await w.next()).value?.event).toBe(WatchEvent.REVISION);
    expect(MAX_WATCH_STREAMS).toBe(2);
    expect((await watches[0]?.next())?.done).toBe(true);
    for (const a of watchAborts) a.abort();

    // Diff from 1 to 2 contains exactly the new site.
    const diff = await mtls.getConfig({ baseRevision: 1n });
    expect(diff.payload.case).toBe("diff");
    if (diff.payload.case === "diff") {
      expect(diff.payload.value.upsertedSites.map((s) => s.id)).toEqual([site.id]);
      expect(diff.payload.value.upsertedSites[0]?.domains[0]?.name).toBe("demo.test");
      expect(diff.payload.value.contentHash).toBe(revision.contentHash);
    }

    // A node cannot poison the cluster's restore floor with an unissued revision.
    expect(diff.revisionReceipt).not.toBe("");
    await expect(
      mtls.reportStatus({
        appliedRevision: BigInt(Number.MAX_SAFE_INTEGER - 1),
        appliedContentHash: revision.contentHash,
        state: ApplyState.APPLIED,
        dataPlaneHealthy: true,
        revisionReceipt: diff.revisionReceipt,
      }),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await latestRevision(ctx.db, clusterId))?.revision).toBe(2);

    // Apply receipt makes the node online with its revision.
    const status = await mtls.reportStatus({
      appliedRevision: 2n,
      appliedContentHash: revision.contentHash,
      state: ApplyState.APPLIED,
      dataPlaneHealthy: true,
      info: {
        hostname: "edge-host",
        engine: "openresty",
        engineVersion: "1.31.1.1",
        supportedFeatures: AGENT_FEATURES,
      },
    });
    expect(status.latestRevision).toBe(2n);
    expect(status.renewCertificate).toBe(false);
    const [node] = await listNodes(ctx.db, clusterId);
    expect(node).toMatchObject({
      online: true,
      appliedRevision: 2,
      applyState: "applied",
      appliedContentHash: revision.contentHash,
      engine: "openresty",
    });
    expect(node?.ipAddresses).toContain("192.0.2.10");

    // Each heartbeat replaces the addresses; only single unicast addresses count.
    const heartbeat = (ipAddresses: string[]) =>
      mtls.reportStatus({
        appliedRevision: 2n,
        appliedContentHash: revision.contentHash,
        state: ApplyState.APPLIED,
        dataPlaneHealthy: true,
        info: {
          hostname: "edge-host",
          engine: "openresty",
          ipAddresses,
          supportedFeatures: AGENT_FEATURES,
        },
      });
    const addressesNow = async () =>
      (await listNodes(ctx.db, clusterId)).find((n) => n.id === enrolled.nodeId)?.ipAddresses;
    await heartbeat(["192.0.2.11", "0.0.0.0/0", "fe80::1", "2001:DB8::5", "192.0.2.11", "edge"]);
    expect(await addressesNow()).toEqual(["192.0.2.11", "2001:db8::5"]);
    // A report without a usable address keeps the last ones.
    await heartbeat(["::/0", "127.0.0.1"]);
    expect(await addressesNow()).toEqual(["192.0.2.11", "2001:db8::5"]);

    // Certificate rotation: the old certificate is accepted until the node uses the new one.
    const clientFor = (certificatePem: string, key: string) =>
      createClient(
        NodeService,
        createConnectTransport({
          baseUrl,
          httpVersion: "2",
          nodeOptions: {
            ca: enrolled.caCertificatePem,
            cert: certificatePem,
            key,
            servername: "localhost",
          },
        }),
      );
    const rotated = await nodeKeyAndCsr();
    const renewed = await mtls.renewCertificate({ csrPem: rotated.csrPem });
    const issued = new x509.X509Certificate(renewed.certificatePem);
    expect(issued.subject).toContain(enrolled.nodeId);
    // Valid from an hour back, for nodes whose clock runs behind.
    expect(Date.now() - issued.notBefore.getTime()).toBeGreaterThan(59 * 60_000);
    expect((await mtls.getConfig({})).payload.case).toBe("snapshot");
    // The node could not install it (clock, lost response, disk) and renews again.
    const retried = await nodeKeyAndCsr();
    const second = await mtls.renewCertificate({ csrPem: retried.csrPem });
    const lost = clientFor(renewed.certificatePem, rotated.keyPem);
    const refusedLost = await lost.getConfig({}).catch((e: unknown) => e);
    expect(refusedLost).toMatchObject({ code: Code.Unauthenticated });
    expect((refusedLost as ConnectError).rawMessage).toContain("superseded");
    expect((await mtls.getConfig({})).payload.case).toBe("snapshot");
    // The first request with the new certificate retires the old one.
    const installed = clientFor(second.certificatePem, retried.keyPem);
    expect((await installed.getConfig({})).payload.case).toBe("snapshot");
    const refusedOld = await mtls.getConfig({}).catch((e: unknown) => e);
    expect(refusedOld).toMatchObject({ code: Code.Unauthenticated });
    expect((refusedOld as ConnectError).rawMessage).toContain("superseded");
    await expect(installed.renewCertificate({ csrPem: "garbage" })).rejects.toMatchObject({
      code: Code.InvalidArgument,
    });
    expect((await installed.getConfig({})).payload.case).toBe("snapshot");

    const audit = await ctx.db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, enrolled.nodeId));
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["node.enroll", "node.certificate_renew"]),
    );
    expect((await latestRevision(ctx.db, clusterId))?.revision).toBe(2);
  });

  it("stores node log batches over mTLS once and answers the cursor (node-logs-v1)", async () => {
    await expect(
      anonymous().reportNodeLogs({ batchSequence: 1n, entries: [] }),
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
    const { nodeId, mtls } = await enroll("node-logs", {}, [...AGENT_FEATURES, NODE_LOGS_FEATURE]);
    expect(await mtls.reportNodeLogs({})).toMatchObject({ batchSequence: 0n, accepted: 0 });
    const batch = {
      batchSequence: 1n,
      entries: [
        {
          time: timestampFromDate(new Date()),
          level: NodeLogLevel.ERROR,
          source: NodeLogSource.NGINX,
          message: "upstream timed out",
          fields: { request: "GET /a?sig=s3cr3t HTTP/1.1" },
        },
      ],
    };
    expect(await mtls.reportNodeLogs(batch)).toMatchObject({ batchSequence: 1n, accepted: 1 });
    expect(await mtls.reportNodeLogs(batch)).toMatchObject({ batchSequence: 1n, accepted: 0 });
    expect(await mtls.reportNodeLogs({})).toMatchObject({ batchSequence: 1n });
    const page = await listNodeLogs(ctx.db, { id: nodeId, limit: 10 });
    expect(page.supported).toBe(true);
    expect(page.entries.map((e) => e.fields.request)).toEqual(["GET /a?[redacted] HTTP/1.1"]);
  });

  it("enrolls a key it knows as that node again, never as a second one (ADR-0067)", async () => {
    const mint = (cluster: string, nodeName = "") =>
      createEnrollmentToken(
        ctx.db,
        { clusterId: cluster, nodeName, ttlMinutes: 10 },
        {
          actor,
          consoleUrl: ctx.env.EDGEWEIR_PUBLIC_URL,
          serverUrl: ctx.env.nodeApiUrl,
          caSha256: ctx.nodeCa.fingerprintSha256,
        },
      );
    const machineId = "ab".repeat(32);
    const first = await mint(clusterId, "edge-same-key");
    const key = await nodeKeyAndCsr();
    const info = { hostname: "same-key", machineId, supportedFeatures: AGENT_FEATURES };
    const enrolled = await anonymous().enroll({ token: first.token, csrPem: key.csrPem, info });
    const nodes = async () =>
      (await ctx.db.select().from(schema.node)).filter((n) => n.hostname === "same-key");

    // The answer was lost: the same token and key again give the same node, a new certificate.
    const retried = await anonymous().enroll({ token: first.token, csrPem: key.csrPem, info });
    expect(retried.nodeId).toBe(enrolled.nodeId);
    expect(retried.certificatePem).not.toBe(enrolled.certificatePem);
    // A new token of the same cluster with that key: the same node, and the token is spent on it.
    const second = await mint(clusterId);
    const again = await anonymous().enroll({ token: second.token, csrPem: key.csrPem, info });
    expect(again.nodeId).toBe(enrolled.nodeId);
    const [spent] = await ctx.db
      .select()
      .from(schema.enrollmentToken)
      .where(eq(schema.enrollmentToken.id, second.tokenId));
    expect(spent?.usedByNodeId).toBe(enrolled.nodeId);
    expect(await nodes()).toHaveLength(1);
    // The certificate it got last works.
    const mtls = createClient(
      NodeService,
      createConnectTransport({
        baseUrl,
        httpVersion: "2",
        nodeOptions: {
          ca: again.caCertificatePem,
          cert: again.certificatePem,
          key: key.keyPem,
          servername: "localhost",
        },
      }),
    );
    await mtls.reportStatus({ appliedRevision: 0n });

    // Another cluster's token with that key, and a used token with another key: refused.
    const other = await ctx.db.transaction((tx) =>
      createClusterTx(tx, { name: "same-key-other", description: "" }, actor),
    );
    const foreign = await mint(other.id);
    await expect(
      anonymous().enroll({ token: foreign.token, csrPem: key.csrPem, info }),
    ).rejects.toMatchObject({ code: Code.PermissionDenied });
    const [unspent] = await ctx.db
      .select()
      .from(schema.enrollmentToken)
      .where(eq(schema.enrollmentToken.id, foreign.tokenId));
    expect(unspent?.usedAt).toBeNull();
    const stranger = await nodeKeyAndCsr();
    await expect(
      anonymous().enroll({ token: first.token, csrPem: stranger.csrPem, info }),
    ).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(await nodes()).toHaveLength(1);

    // A new key on the same machine: a second node, noted as on the machine of the first.
    const twin = await mint(clusterId);
    const cloned = await anonymous().enroll({ token: twin.token, csrPem: stranger.csrPem, info });
    expect(cloned.nodeId).not.toBe(enrolled.nodeId);
    const audits = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "node.enroll"));
    const of = (id: string) => audits.filter((a) => a.targetId === id).map((a) => a.metadata);
    expect(of(enrolled.nodeId).filter((m) => (m as { sameKey?: boolean }).sameKey)).toHaveLength(2);
    expect(of(cloned.nodeId)).toEqual([
      expect.objectContaining({ sameMachineAs: [enrolled.nodeId] }),
    ]);
  });

  it("decommissions a node once it has retired itself (decommission-v1)", async () => {
    const plain = await enroll("node-no-decommission");
    await expect(requestDecommission(ctx, actor, plain.nodeId)).rejects.toMatchObject({
      code: "NODE_CAPABILITY_REQUIRED",
    });
    const { nodeId, mtls } = await enroll("node-decommission", {}, [
      ...AGENT_FEATURES,
      NODE_DECOMMISSION_FEATURE,
    ]);
    await expect(cancelDecommission(ctx, actor, nodeId)).rejects.toMatchObject({
      code: "NODE_DECOMMISSION_NOT_PENDING",
    });
    const asked = await requestDecommission(ctx, actor, nodeId);
    expect(asked.decommissionRequestedAt).not.toBeNull();
    await expect(requestDecommission(ctx, actor, nodeId)).rejects.toMatchObject({
      code: "NODE_DECOMMISSION_PENDING",
    });
    expect((await mtls.reportStatus({ appliedRevision: 0n })).tasksPending).toBe(true);
    expect((await mtls.pullTasks({ purgeOnly: true })).tasks).toHaveLength(0);
    const [task] = (await mtls.pullTasks({ maxTasks: 5 })).tasks;
    expect(task?.kind.case).toBe("decommission");
    // Handed out again until the node answers.
    expect((await mtls.pullTasks({ maxTasks: 5 })).tasks.map((t) => t.id)).toEqual([task?.id]);

    // Failed: the request ends with why.
    await mtls.reportTaskResult({
      taskId: task?.id ?? "",
      state: TaskState.FAILED,
      errorCode: "decommission_failed",
      errorParams: { reason: "cannot stop openresty" },
    });
    const row = async () =>
      (await ctx.db.select().from(schema.node).where(eq(schema.node.id, nodeId)))[0];
    expect(await row()).toMatchObject({
      decommissionRequestedAt: null,
      decommissionTaskId: null,
      decommissionError: "decommission_failed: cannot stop openresty",
    });
    expect((await mtls.pullTasks({ maxTasks: 5 })).tasks).toHaveLength(0);

    // Withdrawn before the node saw it.
    await requestDecommission(ctx, actor, nodeId);
    await cancelDecommission(ctx, actor, nodeId);
    expect((await mtls.pullTasks({ maxTasks: 5 })).tasks).toHaveLength(0);

    // Succeeded: the node is deleted and its certificate revoked.
    await requestDecommission(ctx, actor, nodeId);
    const [retire] = (await mtls.pullTasks({ maxTasks: 5 })).tasks;
    // A stale task id is not this decommission.
    await mtls.reportTaskResult({ taskId: task?.id ?? "", state: TaskState.SUCCEEDED });
    expect(await row()).toBeDefined();
    await mtls.reportTaskResult({ taskId: retire?.id ?? "", state: TaskState.SUCCEEDED });
    expect(await row()).toBeUndefined();
    const revoked = await ctx.db
      .select()
      .from(schema.nodeCertificateRevocation)
      .where(eq(schema.nodeCertificateRevocation.nodeId, nodeId));
    expect(revoked.map((r) => r.reason)).toContain("node decommissioned");
    await expect(mtls.reportStatus({ appliedRevision: 0n })).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    const actions = (await ctx.db.select().from(schema.auditLog))
      .filter((a) => a.targetId === nodeId)
      .map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "node.decommission",
        "node.decommission_failed",
        "node.decommission_cancel",
        "node.delete",
      ]),
    );
  });

  it("hands a debug log pull to the node and stores its upload once (debug-logs-v1)", async () => {
    const { nodeId, mtls } = await enroll("node-debug", {}, [
      ...AGENT_FEATURES,
      NODE_DEBUG_LOGS_FEATURE,
    ]);
    const pull = await pullDebugLogs(ctx, actor, {
      id: nodeId,
      components: [],
      sources: ["lua"],
    });
    const { tasks } = await mtls.pullTasks({ maxTasks: 5 });
    expect(tasks.map((t) => t.id)).toEqual([pull.id]);
    expect(tasks[0]?.kind.case).toBe("debugLogs");
    // Not on the purge lane, and not twice while leased.
    expect((await mtls.pullTasks({ purgeOnly: true })).tasks).toHaveLength(0);
    expect((await mtls.pullTasks({})).tasks).toHaveLength(0);
    await expect(
      anonymous().uploadDebugLogs({ taskId: pull.id, entries: [] }),
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
    await mtls.uploadDebugLogs({
      taskId: pull.id,
      entries: [
        {
          time: timestampFromDate(new Date()),
          level: NodeLogLevel.DEBUG,
          source: NodeLogSource.LUA,
          message: "cache miss /a?sig=s3cr3t",
        },
      ],
    });
    await expect(mtls.uploadDebugLogs({ taskId: pull.id, entries: [] })).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });
    await mtls.reportTaskResult({ taskId: pull.id, state: TaskState.SUCCEEDED, succeeded: 1 });
    const stored = await getDebugLog(ctx.db, { id: nodeId, pullId: pull.id });
    expect(stored.state).toBe("succeeded");
    expect(stored.entries.map((e) => [e.level, e.message])).toEqual([
      ["debug", "cache miss /a?[redacted]"],
    ]);
  });

  it("refuses disabled nodes, ends their watch stream and revokes deleted nodes", async () => {
    const token = await createEnrollmentToken(
      ctx.db,
      { clusterId, nodeName: "edge-2", ttlMinutes: 10 },
      {
        actor,
        consoleUrl: ctx.env.EDGEWEIR_PUBLIC_URL,
        serverUrl: ctx.env.nodeApiUrl,
        caSha256: ctx.nodeCa.fingerprintSha256,
      },
    );
    const { csrPem, keyPem } = await nodeKeyAndCsr();
    const enrolled = await anonymous().enroll({
      token: token.token,
      csrPem,
      info: { supportedFeatures: AGENT_FEATURES },
    });
    const mtls = createClient(
      NodeService,
      createConnectTransport({
        baseUrl,
        httpVersion: "2",
        nodeOptions: {
          ca: enrolled.caCertificatePem,
          cert: enrolled.certificatePem,
          key: keyPem,
          servername: "localhost",
        },
      }),
    );
    const [row] = await ctx.db
      .select()
      .from(schema.node)
      .where(eq(schema.node.id, enrolled.nodeId));
    const [group] = await ctx.db
      .select()
      .from(schema.nodeGroup)
      .where(eq(schema.nodeGroup.clusterId, clusterId));
    // Enrolled nodes join the cluster's default node group.
    expect(row?.nodeGroupId).toBe(group?.id);

    // An open watch stream ends as soon as the node is disabled.
    const stream = mtls.watchConfig({ knownRevision: 0n });
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.event).toBe(WatchEvent.REVISION);
    await setNodeStatus(ctx.db, enrolled.nodeId, "disabled", actor);
    ctx.events.emitLocal({ clusterId, revision: 99, contentHash: "wake" });
    await expect(iterator.next()).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(mtls.getConfig({})).rejects.toMatchObject({ code: Code.PermissionDenied });

    // A disabled node still renews its certificate, so it is valid once the node is enabled.
    const renewal = await nodeKeyAndCsr();
    const renewed = await mtls.renewCertificate({ csrPem: renewal.csrPem });
    const fresh = createClient(
      NodeService,
      createConnectTransport({
        baseUrl,
        httpVersion: "2",
        nodeOptions: {
          ca: enrolled.caCertificatePem,
          cert: renewed.certificatePem,
          key: renewal.keyPem,
          servername: "localhost",
        },
      }),
    );
    await expect(fresh.getConfig({})).rejects.toMatchObject({ code: Code.PermissionDenied });

    await setNodeStatus(ctx.db, enrolled.nodeId, "active", actor);
    expect((await fresh.getConfig({})).payload.case).toBe("snapshot");
    // The renewal is not used yet by `mtls`: renew once more so both serials are on the row.
    const pending = await nodeKeyAndCsr();
    await fresh.renewCertificate({ csrPem: pending.csrPem });
    expect((await fresh.getConfig({})).payload.case).toBe("snapshot");

    // Deleting revokes the certificates: the agent can no longer reconnect.
    const [before] = await ctx.db
      .select()
      .from(schema.node)
      .where(eq(schema.node.id, enrolled.nodeId));
    await deleteNode(ctx.db, enrolled.nodeId, actor);
    const revoked = await ctx.db
      .select()
      .from(schema.nodeCertificateRevocation)
      .where(eq(schema.nodeCertificateRevocation.nodeId, enrolled.nodeId));
    expect(revoked.map((r) => r.serial).sort()).toEqual(
      [before?.certSerial, before?.previousCertSerial].map((s) => normalizeSerial(s)).sort(),
    );
    expect(
      revoked.find((r) => r.serial === normalizeSerial(before?.certSerial))?.fingerprintSha256,
    ).toBe(before?.certFingerprint);
    expect(row?.certFingerprint).not.toBe(before?.certFingerprint);
    const refused = await fresh.getConfig({}).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ConnectError);
    expect((refused as ConnectError).code).toBe(Code.Unauthenticated);
    expect((refused as ConnectError).rawMessage).toContain("revoked");
  });

  it("delivers origin credentials, typed tasks and origin health over mTLS", async () => {
    const token = await createEnrollmentToken(
      ctx.db,
      { clusterId, nodeName: "edge-3", ttlMinutes: 10 },
      {
        actor,
        consoleUrl: ctx.env.EDGEWEIR_PUBLIC_URL,
        serverUrl: ctx.env.nodeApiUrl,
        caSha256: ctx.nodeCa.fingerprintSha256,
      },
    );
    const { csrPem, keyPem } = await nodeKeyAndCsr();
    const enrolled = await anonymous().enroll({
      token: token.token,
      csrPem,
      info: { supportedFeatures: AGENT_FEATURES },
    });
    const mtls = createClient(
      NodeService,
      createConnectTransport({
        baseUrl,
        httpVersion: "2",
        nodeOptions: {
          ca: enrolled.caCertificatePem,
          cert: enrolled.certificatePem,
          key: keyPem,
          servername: "localhost",
        },
      }),
    );
    const s3Origin = (accessKeyId: string, secretAccessKey: string) => ({
      address: "minio",
      port: 9000,
      s3: { region: "us-east-1", bucket: "media", accessKeyId, secretAccessKey },
    });
    const own = await createSite(
      ctx.db,
      siteCreateInput.parse({
        name: "bucket-own",
        domains: ["own.bucket.test"],
        origins: [s3Origin("AKIDOWN", "own-secret"), { address: "backup", backup: true }],
      }),
      { actor, masterKey: ctx.masterKey },
    );
    const otherCluster = await ctx.db.transaction((tx) =>
      createClusterTx(tx, { name: "other", description: "" }, actor),
    );
    const foreign = await createSite(
      ctx.db,
      siteCreateInput.parse({
        name: "bucket-foreign",
        clusterId: otherCluster.id,
        domains: ["foreign.bucket.test"],
        origins: [s3Origin("AKIDFOREIGN", "foreign-secret")],
      }),
      { actor, masterKey: ctx.masterKey },
    );
    const credentialOf = async (siteId: string) =>
      (
        await ctx.db
          .select()
          .from(schema.originCredential)
          .where(eq(schema.originCredential.siteId, siteId))
      )[0]?.id ?? "";
    const ownId = await credentialOf(own.site.id);
    const foreignId = await credentialOf(foreign.site.id);

    // Only credentials of the node's own cluster are handed out.
    const creds = await mtls.getOriginCredentials({ ids: [ownId, foreignId, "not-a-uuid"] });
    expect(creds.credentials).toHaveLength(1);
    expect(creds.credentials[0]).toMatchObject({
      id: ownId,
      version: 1n,
      accessKeyId: "AKIDOWN",
      secretAccessKey: "own-secret",
    });

    // A new task wakes the watch stream with a TASKS event.
    const abort = new AbortController();
    const stream = mtls.watchConfig({ knownRevision: 0n }, { signal: abort.signal });
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.event).toBe(WatchEvent.REVISION);
    const task = await createCacheTask(
      ctx.db,
      { type: "url", urls: ["http://own.bucket.test/a.png?x=1"], siteIds: [] },
      { actor },
    );
    ctx.events.emitTasksLocal({ clusterIds: [clusterId] });
    expect((await iterator.next()).value?.event).toBe(WatchEvent.TASKS);
    abort.abort();

    const heartbeat = await mtls.reportStatus({ appliedRevision: 1n, state: ApplyState.APPLIED });
    expect(heartbeat.tasksPending).toBe(true);
    const pulled = await mtls.pullTasks({ maxTasks: 5 });
    expect(pulled.tasks).toHaveLength(1);
    const nodeTask = pulled.tasks[0];
    expect(nodeTask?.id).toBe(task.id);
    expect(nodeTask?.kind.case).toBe("purge");
    if (nodeTask?.kind.case === "purge") {
      expect(nodeTask.kind.value.targets).toEqual([
        expect.objectContaining({
          siteId: own.site.id,
          type: PurgeType.URL,
          host: "own.bucket.test",
          path: "/a.png",
          query: "x=1",
        }),
      ]);
    }
    expect((await mtls.pullTasks({})).tasks).toHaveLength(0);

    await mtls.reportTaskResult({
      taskId: task.id,
      state: TaskState.SUCCEEDED,
      succeeded: 1,
      finishedAt: timestampFromDate(new Date()),
    });
    const [delivery] = await ctx.db
      .select()
      .from(schema.cacheTaskNode)
      .where(eq(schema.cacheTaskNode.nodeId, enrolled.nodeId));
    expect(delivery).toMatchObject({ state: "succeeded", succeeded: 1 });
    await expect(
      mtls.reportTaskResult({ taskId: task.id, state: TaskState.UNSPECIFIED }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });

    // Origin health rides on the heartbeat.
    const primary = own.site.origins[0]?.id ?? "";
    const after = await mtls.reportStatus({
      appliedRevision: 1n,
      state: ApplyState.APPLIED,
      originHealth: [
        {
          siteId: own.site.id,
          originId: primary,
          healthy: false,
          consecutiveFailures: 3,
          lastError: "connect timeout",
          lastFailureAt: timestampFromDate(new Date()),
        },
      ],
    });
    expect(after.tasksPending).toBe(false);
    const health = await ctx.db
      .select()
      .from(schema.originHealth)
      .where(eq(schema.originHealth.nodeId, enrolled.nodeId));
    expect(health).toEqual([
      expect.objectContaining({ originId: primary, healthy: false, lastError: "connect timeout" }),
    ]);

    // Stats are summed per minute and site in one upsert; other clusters' sites are dropped.
    const bucketStart = Math.floor(Date.now() / 60000) * 60000 - 120000;
    const minute = timestampFromDate(new Date(bucketStart + 30000));
    expect((await mtls.reportStatsV2({})).batchSequence).toBe(0n);
    const stats = await mtls.reportStatsV2({
      batchSequence: 1n,
      stats: [
        {
          minute,
          siteId: own.site.id,
          requests: 2n,
          cacheHits: 1n,
          statusCodes: { 200: 2n },
          extCounters: { "ext.hello-header.greeted": 2n, "ext.hello-header.faults": 1n },
          wafRules: [{ value: "942100", count: 2n }],
          loggedRules: [{ value: "00000000-0000-4000-8000-00000000106a", count: 2n }],
        },
        {
          minute,
          siteId: own.site.id,
          requests: 3n,
          statusCodes: { 200: 1n, 404: 2n },
          extCounters: { "ext.hello-header.greeted": 3n, "ext.hello-header.bad": 2n ** 53n },
          wafRules: [
            { value: "942100", count: 1n },
            { value: "920350", count: 1n },
          ],
          loggedRules: [
            { value: "00000000-0000-4000-8000-00000000106a", count: 3n },
            { value: "not-a-rule-id", count: 5n },
          ],
        },
        {
          minute,
          siteId: foreign.site.id,
          requests: 7n,
          extCounters: { "ext.hello-header.greeted": 7n },
        },
      ],
    });
    expect(stats.accepted).toBe(2);
    expect(
      (
        await mtls.reportStatsV2({
          batchSequence: 1n,
          stats: [{ minute, siteId: own.site.id, requests: 100n }],
        })
      ).accepted,
    ).toBe(0);
    await mtls.reportStatsV2({
      batchSequence: 2n,
      stats: [{ minute, siteId: own.site.id, requests: 1n }],
    });
    expect((await mtls.reportStatsV2({})).batchSequence).toBe(2n);
    // The statistics watermark rides on cursor queries: whole minutes, never backwards,
    // never more than a minute ahead of the console clock.
    const watermark = async () =>
      (
        await ctx.db
          .select({ at: schema.nodeStatsCursor.completeUntil })
          .from(schema.nodeStatsCursor)
          .where(eq(schema.nodeStatsCursor.nodeId, enrolled.nodeId))
      )[0]?.at;
    await mtls.reportStatsV2({ completeUntil: timestampFromDate(new Date(bucketStart + 60030)) });
    expect(await watermark()).toEqual(new Date(bucketStart + 60000));
    expect(
      (await mtls.reportStatsV2({ completeUntil: timestampFromDate(new Date(bucketStart)) }))
        .batchSequence,
    ).toBe(2n);
    expect(await watermark()).toEqual(new Date(bucketStart + 60000));
    await mtls.reportStatsV2({ completeUntil: timestampFromDate(new Date(Date.now() + 3600000)) });
    expect((await watermark())?.getTime()).toBeLessThanOrEqual(Date.now() + 60000);
    const counted = await ctx.db
      .select()
      .from(schema.nodeMinuteStats)
      .where(eq(schema.nodeMinuteStats.nodeId, enrolled.nodeId));
    expect(counted).toEqual([
      expect.objectContaining({
        minute: new Date(bucketStart),
        siteId: own.site.id,
        requests: 6,
        cacheHits: 1,
        statusCodes: { "200": 3, "404": 2 },
        wafRules: { "942100": 3, "920350": 1 },
        loggedRules: { "00000000-0000-4000-8000-00000000106a": 5 },
        extCounters: { "ext.hello-header.greeted": 5, "ext.hello-header.faults": 1 },
      }),
    ]);
    const reader = await createAccessKey(
      ctx,
      actor.id,
      { name: "stats", scope: "read", requestsPerMinute: null },
      actor,
    );
    const app = createApp(ctx);
    const path = `/api/v1/sites/${own.site.id}/extensions/hello-header/stats`;
    for (const range of ["24h", "7d"]) {
      const response = await app.request(`${ctx.env.EDGEWEIR_PUBLIC_URL}${path}?range=${range}`, {
        headers: { "x-api-key": reader.key },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ totals: counted[0]?.extCounters });
    }
  });

  it("stores the error codes nodes report and returns them with the text (CP-M9)", async () => {
    const { nodeId, mtls } = await enroll("edge-codes");
    const { site } = await demoSite("codes", [
      { address: "primary.test" },
      { address: "legacy.test" },
      { address: "odd.test" },
    ]);
    const [primary, legacy, odd] = site.origins.map((o) => o.id);
    const failedAt = timestampFromDate(new Date());
    await mtls.reportStatus({
      appliedRevision: 1n,
      state: ApplyState.APPLIED,
      originHealth: [
        {
          siteId: site.id,
          originId: primary,
          healthy: false,
          consecutiveFailures: 3,
          lastError: "HTTP 503",
          lastErrorCode: "upstream_status",
          lastErrorParams: { status: "503" },
          lastFailureAt: failedAt,
        },
        // A node before v0.2.1: text only, mapped to a code where that is unambiguous.
        {
          siteId: site.id,
          originId: legacy,
          healthy: false,
          consecutiveFailures: 3,
          lastError: "dns legacy.test: server failure",
          lastFailureAt: failedAt,
        },
        // Malformed codes and parameters are dropped, the text stays.
        {
          siteId: site.id,
          originId: odd,
          healthy: false,
          consecutiveFailures: 1,
          lastError: "timeout or HTTP 504",
          lastErrorCode: "Not A Code!",
          lastErrorParams: { "bad-key": "x", ok: "y".repeat(600) },
          lastFailureAt: failedAt,
        },
      ],
    });
    const [stored] = await ctx.db
      .select()
      .from(schema.originHealth)
      .where(eq(schema.originHealth.originId, primary ?? ""));
    expect(stored).toMatchObject({
      lastErrorCode: "upstream_status",
      lastErrorParams: { status: "503" },
    });
    const health = await siteOriginHealth(ctx.db, site.id);
    const nodeOf = (originId: string | undefined) =>
      health.find((h) => h.originId === originId)?.nodes.find((n) => n.nodeId === nodeId);
    expect(health.find((h) => h.originId === primary)).toMatchObject({
      lastError: "HTTP 503",
      lastErrorCode: "upstream_status",
      lastErrorParams: { status: "503" },
    });
    expect(nodeOf(legacy)).toMatchObject({
      lastError: "dns legacy.test: server failure",
      lastErrorCode: "dns_failed",
      lastErrorParams: { host: "legacy.test" },
    });
    expect(nodeOf(odd)).toMatchObject({ lastError: "timeout or HTTP 504", lastErrorCode: "" });
    const [oddRow] = await ctx.db
      .select()
      .from(schema.originHealth)
      .where(eq(schema.originHealth.originId, odd ?? ""));
    expect(oddRow?.lastErrorParams).toEqual({ ok: "y".repeat(500) });

    // Task results carry a code and parameters next to the text.
    const purge = await createCacheTask(
      ctx.db,
      { type: "url", urls: ["http://codes.test/a"], siteIds: [] },
      { actor },
    );
    const prefetch = await createCacheTask(
      ctx.db,
      { type: "prefetch", urls: ["http://codes.test/b", "http://codes.test/c"], siteIds: [] },
      { actor },
    );
    const old = await createCacheTask(
      ctx.db,
      { type: "prefix", urls: ["http://codes.test/c/"], siteIds: [] },
      { actor },
    );
    expect((await mtls.pullTasks({})).tasks.map((t) => t.id).sort()).toEqual(
      [purge.id, prefetch.id, old.id].sort(),
    );
    const finishedAt = timestampFromDate(new Date());
    await mtls.reportTaskResult({
      taskId: purge.id,
      state: TaskState.FAILED,
      failed: 1,
      message: "data plane unavailable, the purge applies when it recovers: x",
      errorCode: "purge_failed",
      finishedAt,
    });
    const params = {
      failed: "1",
      total: "2",
      url: "http://codes.test/c",
      reason: "status",
      status: "404",
    };
    await mtls.reportTaskResult({
      taskId: prefetch.id,
      state: TaskState.FAILED,
      succeeded: 1,
      failed: 1,
      message: "http://codes.test/c: HTTP 404",
      errorCode: "prefetch_failed",
      errorParams: params,
      finishedAt,
    });
    await mtls.reportTaskResult({
      taskId: old.id,
      state: TaskState.FAILED,
      message: "unsupported task type; upgrade edgeweir-node",
      finishedAt,
    });
    const nodeResult = async (taskId: string) =>
      (await getCacheTask(ctx.db, taskId)).nodes.find((n) => n.nodeId === nodeId);
    expect(await nodeResult(purge.id)).toMatchObject({
      state: "failed",
      errorCode: "purge_failed",
      errorParams: {},
      message: "data plane unavailable, the purge applies when it recovers: x",
    });
    expect(await nodeResult(prefetch.id)).toMatchObject({
      errorCode: "prefetch_failed",
      errorParams: params,
      message: "http://codes.test/c: HTTP 404",
    });
    expect(await nodeResult(old.id)).toMatchObject({
      errorCode: "task_unsupported",
      errorParams: { type: "unknown" },
    });
  });

  it("hands a node back after more than 7 days a whole-site purge for expired purges (N-M4)", async () => {
    const { nodeId, mtls } = await enroll("edge-away");
    const { site } = await demoSite("away");
    const task = await createCacheTask(
      ctx.db,
      { type: "url", urls: ["http://away.test/a.js", "http://away.test/b.js"], siteIds: [] },
      { actor },
    );
    await ctx.db
      .update(schema.cacheTask)
      .set({ createdAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) })
      .where(eq(schema.cacheTask.id, task.id));

    const status = await mtls.reportStatus({ appliedRevision: 1n, state: ApplyState.APPLIED });
    expect(status.tasksPending).toBe(true);
    const pulled = await mtls.pullTasks({});
    expect(pulled.tasks).toHaveLength(1);
    const [recovery] = pulled.tasks;
    expect(recovery?.id).not.toBe(task.id);
    expect(recovery?.kind.case).toBe("purge");
    if (recovery?.kind.case === "purge") {
      expect(recovery.kind.value.targets).toEqual([
        expect.objectContaining({ siteId: site.id, type: PurgeType.SITE, host: "", path: "" }),
      ]);
    }
    await mtls.reportTaskResult({
      taskId: recovery?.id ?? "",
      state: TaskState.SUCCEEDED,
      succeeded: 1,
      finishedAt: timestampFromDate(new Date()),
    });
    // Once: nothing further, and the heartbeat stops asking the node to pull.
    expect((await mtls.pullTasks({})).tasks).toHaveLength(0);
    expect(
      (await mtls.reportStatus({ appliedRevision: 1n, state: ApplyState.APPLIED })).tasksPending,
    ).toBe(false);
    const original = await getCacheTask(ctx.db, task.id);
    const mine = original.nodes.find((n) => n.nodeId === nodeId);
    expect(mine).toMatchObject({ state: "failed", errorCode: "task_expired" });
    expect(mine?.recoveredAt).not.toBeNull();
    const made = await getCacheTask(ctx.db, recovery?.id ?? "");
    expect(made).toMatchObject({ source: "recovery", state: "succeeded", targets: ["away"] });
  });

  it("repeats a watch refresh that failed outside the stream (audit 2026-10-01 P0-1)", async () => {
    const { mtls } = await enroll("refresh-test");
    const abort = new AbortController();
    const iterator = mtls
      .watchConfig({ knownRevision: 0n }, { signal: abort.signal })
      [Symbol.asyncIterator]();
    expect((await iterator.next()).value?.event).toBe(WatchEvent.REVISION);
    const { revision } = await demoSite("refresh");
    // The read for the event fails, as while PostgreSQL restarts; it must not
    // reject unhandled, and the stream still delivers the revision.
    const select = ctx.db.select;
    ctx.db.select = (() => {
      ctx.db.select = select;
      throw new Error("database unreachable");
    }) as typeof select;
    ctx.events.emitLocal({ clusterId, revision: revision.revision, contentHash: "" });
    expect(ctx.db.select).toBe(select);
    const notified = await iterator.next();
    expect(notified.value?.latestRevision).toBe(BigInt(revision.revision));
    expect(notified.value?.contentHash).toBe(revision.contentHash);
    abort.abort();
  });

  it("bounds request bodies, unread without a client certificate (audit 2026-10-01 P0-2)", async () => {
    // 20 MiB that gzip turns into a few KiB.
    const bomb = "a".repeat(20 << 20);
    await expect(
      anonymous(gzip).reportLogs({ batchSequence: 1n, logs: [{ path: bomb }] }),
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(
      anonymous(gzip).enroll({ token: "a".repeat(1 << 20), csrPem: "csr" }),
    ).rejects.toMatchObject({ code: Code.ResourceExhausted });
    const { mtls } = await enroll("limits-test", gzip);
    await expect(
      mtls.reportLogs({ batchSequence: 1n, logs: [{ path: bomb }] }),
    ).rejects.toMatchObject({ code: Code.ResourceExhausted });
    expect(
      await mtls.reportLogs({ batchSequence: 1n, logs: [{ path: `/${"a".repeat(2047)}` }] }),
    ).toBeDefined();
  });

  it("closes connections without traffic", async () => {
    const idle = await startNodeChannel(ctx, { idleTimeoutMs: 200 });
    const { port } = idle.server.address() as { port: number };
    const session = http2.connect(`https://localhost:${port}`, { ca: ctx.nodeCa.certificatePem });
    session.on("error", () => {});
    await once(session, "connect");
    await once(session, "close");
    await idle.close();
  });

  it("rejects unknown tokens", async () => {
    const { csrPem } = await nodeKeyAndCsr();
    await expect(anonymous().enroll({ token: "ewt_nope", csrPem })).rejects.toMatchObject({
      code: Code.PermissionDenied,
    });
  });
  it("withholds TLS revisions from old agents and gates certificate material with mTLS", async () => {
    // An agent from before tls-v1.
    const { mtls, nodeId } = await enroll("capability-test", {}, []);
    const { site } = await demoSite("capability");
    const material = await ctx.nodeCa.issueServerCertificate(["capability.test"]);
    const certificateContext = { actor };
    const certificate = await uploadCertificate(
      ctx,
      {
        name: "capability",
        chainPem: material.certificatePem,
        privateKeyPem: material.privateKeyPem,
      },
      certificateContext,
    );
    await updateHttps(
      ctx,
      site.id,
      tlsSettings.parse({ certificateId: certificate.id }),
      certificateContext,
    );
    await expect(mtls.getConfig({})).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await listNodes(ctx.db, clusterId)).find((n) => n.id === nodeId)?.upgradeRequired).toBe(
      true,
    );
    await mtls.reportStatus({
      info: {
        agentVersion: "dev",
        supportedFeatures: ["tls-v1", "http01-v1", "http3-v1", "stats-sequence-v1"],
      },
    });
    expect((await mtls.getConfig({})).payload.case).toBe("snapshot");
    expect((await listNodes(ctx.db, clusterId)).find((n) => n.id === nodeId)?.upgradeRequired).toBe(
      false,
    );
    await expect(anonymous().getCertificates({ ids: [certificate.id] })).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    expect(
      (await mtls.getCertificates({ ids: [certificate.id] })).certificates[0]?.privateKeyPem,
    ).toBe(material.privateKeyPem);
  });
  it("hands out host and tag purges, mobile prefetches only for device-type keys, and sitemap tasks", async () => {
    const { mtls } = await enroll("edge-g4-tasks");
    const devices = await createSite(
      ctx.db,
      siteCreateInput.parse({
        name: "devices",
        domains: ["devices.test"],
        origins: [{ address: "whoami" }],
        cacheSettings: { cacheKey: { deviceType: true } },
      }),
      { actor, masterKey: ctx.masterKey },
    );
    const { site: plain } = await demoSite("plain");
    // Every active node of the cluster runs the new task types.
    for (const node of await ctx.db
      .select()
      .from(schema.node)
      .where(eq(schema.node.clusterId, clusterId)))
      await ctx.db
        .update(schema.node)
        .set({
          supportedFeatures: [
            ...new Set([...node.supportedFeatures, "purge-tag-v1", "prefetch-v2"]),
          ],
        })
        .where(eq(schema.node.id, node.id));
    const create = (input: CacheTaskCreateInput) =>
      createCacheTask(ctx.db, cacheTaskCreateInput.parse(input), { actor });
    const host = await create({ type: "host", hosts: ["devices.test"] });
    const tag = await create({
      type: "tag",
      siteIds: [plain.id, devices.site.id],
      tags: ["Product-1"],
    });
    const prefetch = await create({
      type: "prefetch",
      urls: ["http://devices.test/app.js", "http://plain.test/app.js"],
      variants: ["desktop", "mobile"],
    });
    const mobileSitemap = await create({
      type: "sitemap",
      urls: ["https://devices.test/sitemap.xml"],
      variants: ["mobile"],
      maxUrls: 20,
    });
    const plainSitemap = await create({
      type: "sitemap",
      urls: ["http://plain.test/sitemap.xml.gz"],
      variants: ["desktop", "mobile"],
    });
    const { tasks } = await mtls.pullTasks({ maxTasks: 10 });
    const kind = (id: string) => tasks.find((task) => task.id === id)?.kind;
    expect(kind(host.id)).toEqual({
      case: "purge",
      value: expect.objectContaining({
        targets: [
          expect.objectContaining({
            siteId: devices.site.id,
            type: PurgeType.HOST,
            host: "devices.test",
            path: "",
            tag: "",
          }),
        ],
      }),
    });
    expect(kind(tag.id)).toEqual({
      case: "purge",
      value: expect.objectContaining({
        targets: [
          expect.objectContaining({
            siteId: devices.site.id,
            type: PurgeType.TAG,
            tag: "product-1",
            host: "",
          }),
          expect.objectContaining({ siteId: plain.id, type: PurgeType.TAG, tag: "product-1" }),
        ],
      }),
    });
    // Mobile only where the cache key separates devices; one request elsewhere.
    expect(kind(prefetch.id)).toEqual({
      case: "prefetch",
      value: expect.objectContaining({
        targets: [
          expect.objectContaining({
            siteId: devices.site.id,
            url: "http://devices.test/app.js",
            variant: DeviceVariant.DESKTOP,
          }),
          expect.objectContaining({
            siteId: devices.site.id,
            url: "http://devices.test/app.js",
            variant: DeviceVariant.MOBILE,
          }),
          expect.objectContaining({
            siteId: plain.id,
            url: "http://plain.test/app.js",
            variant: DeviceVariant.UNSPECIFIED,
          }),
        ],
      }),
    });
    expect(kind(mobileSitemap.id)).toEqual({
      case: "sitemap",
      value: expect.objectContaining({
        siteId: devices.site.id,
        url: "https://devices.test/sitemap.xml",
        maxUrls: 20,
        variants: [DeviceVariant.MOBILE],
      }),
    });
    expect(kind(plainSitemap.id)).toEqual({
      case: "sitemap",
      value: expect.objectContaining({
        siteId: plain.id,
        url: "http://plain.test/sitemap.xml.gz",
        maxUrls: 1000,
        variants: [DeviceVariant.DESKTOP],
      }),
    });
    // The device type is read when the node pulls the task.
    const late = await create({
      type: "prefetch",
      urls: ["http://plain.test/late.js"],
      variants: ["mobile"],
    });
    await ctx.db
      .update(schema.site)
      .set({ cacheKey: { deviceType: true } })
      .where(eq(schema.site.id, plain.id));
    const [pulled] = (await mtls.pullTasks({})).tasks;
    expect(pulled?.id).toBe(late.id);
    expect(pulled?.kind).toEqual({
      case: "prefetch",
      value: expect.objectContaining({
        targets: [
          expect.objectContaining({
            siteId: plain.id,
            url: "http://plain.test/late.js",
            variant: DeviceVariant.MOBILE,
          }),
        ],
      }),
    });
    await ctx.db.update(schema.site).set({ cacheKey: {} }).where(eq(schema.site.id, plain.id));
  });

  it("stores passive and active origin health from heartbeats, one entry per check", async () => {
    const { nodeId, mtls } = await enroll("edge-g4-health");
    const { site } = await demoSite("checked", [{ address: "checked-origin.test" }]);
    const originId = site.origins[0]?.id ?? "";
    const failedAt = timestampFromDate(new Date());
    await mtls.reportStatus({
      appliedRevision: 1n,
      state: ApplyState.APPLIED,
      originHealth: [
        // A node before v0.12.0 leaves the source out: passive.
        {
          siteId: site.id,
          originId,
          healthy: false,
          consecutiveFailures: 3,
          lastError: "connect timeout",
          lastErrorCode: "timeout",
          lastFailureAt: failedAt,
          downUntil: timestampFromDate(new Date(Date.now() + 30_000)),
        },
        {
          siteId: site.id,
          originId,
          source: OriginHealthSource.ACTIVE,
          healthy: false,
          consecutiveFailures: 4,
          lastError: "HTTP 500",
          lastErrorCode: "upstream_status",
          lastErrorParams: { status: "500" },
          lastFailureAt: failedAt,
        },
        // A second passive entry for the same origin is dropped.
        {
          siteId: site.id,
          originId,
          source: OriginHealthSource.PASSIVE,
          healthy: true,
          consecutiveFailures: 0,
        },
      ],
    });
    const rows = () =>
      ctx.db
        .select()
        .from(schema.originHealth)
        .where(eq(schema.originHealth.nodeId, nodeId))
        .orderBy(schema.originHealth.source);
    expect((await rows()).map((r) => [r.source, r.healthy, r.consecutiveFailures])).toEqual([
      ["active", false, 4],
      ["passive", false, 3],
    ]);
    const [health] = await siteOriginHealth(ctx.db, site.id);
    expect(health?.downNodes).toBe(1);
    expect(health?.nodes.map((n) => [n.nodeId === nodeId, n.source, n.lastErrorCode])).toEqual([
      [true, "active", "upstream_status"],
      [true, "passive", "timeout"],
    ]);
    // Every heartbeat replaces the node's entries of both checks.
    await mtls.reportStatus({ appliedRevision: 1n, state: ApplyState.APPLIED, originHealth: [] });
    expect(await rows()).toEqual([]);
  });

  it("keeps the request ids nodes log, drops malformed ones and filters by them", async () => {
    const { mtls } = await enroll("edge-g4-logs");
    const { site } = await demoSite("requests");
    await ctx.db
      .update(schema.site)
      .set({ logSampleRate: 10000 })
      .where(eq(schema.site.id, site.id));
    const now = Date.now();
    const log = (requestId: string, path: string) => ({
      time: timestampFromDate(new Date(now)),
      siteId: site.id,
      clientIp: "192.0.2.10",
      method: "GET",
      host: "requests.test",
      path,
      status: 503,
      bytesSent: 10n,
      durationMs: 1,
      cacheStatus: "MISS",
      sampleRate: 10000,
      requestId,
    });
    const id = "0f9e8d7c6b5a4f3e:edge-1";
    const res = await mtls.reportLogs({
      batchSequence: 1n,
      logs: [log(id, "/a"), log("bad id <script>", "/b"), log("x".repeat(129), "/c")],
    });
    expect(res.accepted).toBe(3);
    const query = {
      siteId: site.id,
      from: new Date(now - 60_000).toISOString(),
      to: new Date(now + 60_000).toISOString(),
      ip: "",
      path: "",
      limit: 10,
    };
    const all = await queryLogs(ctx, query);
    expect(all.entries.map((e) => [e.path, e.requestId]).sort()).toEqual([
      ["/a", id],
      ["/b", ""],
      ["/c", ""],
    ]);
    const one = await queryLogs(ctx, { ...query, requestId: id });
    expect(one.entries.map((e) => e.path)).toEqual(["/a"]);
    const csv = logsCsv(one.entries).split("\r\n");
    expect(csv[0]).toContain(",nodeId,requestId,ja4,");
    expect(csv[1]).toContain(`"${id}"`);
  });

  it("withholds subdivision rules from nodes without a City MMDB", async () => {
    const { mtls, nodeId } = await enroll("subdivision-test");
    const agent = [
      "tls-v1",
      "http01-v1",
      "http3-v1",
      "rules-v1",
      "stats-sequence-v1",
      "access-logs-v1",
    ];
    const report = (geo: string[]) =>
      mtls.reportStatus({ info: { agentVersion: "dev", supportedFeatures: [...agent, ...geo] } });
    const upgradeRequired = async () =>
      (await listNodes(ctx.db, clusterId)).find((n) => n.id === nodeId)?.upgradeRequired;
    const platform = { actor };
    // Install the rule while all active nodes have City, then lose that database.
    await ctx.db.update(schema.node).set({
      supportedFeatures: sql`${schema.node.supportedFeatures} || ARRAY['geoip-city-v1','geoip-subdivision-v1']`,
    });
    await saveRules(
      ctx,
      null,
      [
        {
          name: "subdivision",
          phase: "waf-custom",
          expression: 'ip.geoip.subdivision eq "AUK"',
          enabled: true,
          action: { kind: "log" },
        },
      ],
      platform,
    );
    // IPinfo Lite alone: country data (geoip-city-v1), no subdivisions.
    await report(["geoip-country-v1", "geoip-city-v1", "geoip-asn-v1"]);
    await expect(mtls.getConfig({})).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(await upgradeRequired()).toBe(true);
    // Before geoip-country-v1, geoip-city-v1 always came from a City MMDB.
    await report(["geoip-city-v1"]);
    expect((await mtls.getConfig({})).payload.case).toBe("snapshot");
    await report(["geoip-country-v1", "geoip-city-v1", "geoip-subdivision-v1"]);
    expect((await mtls.getConfig({})).payload.case).toBe("snapshot");
    expect(await upgradeRequired()).toBe(false);
    await report([]);
    await expect(mtls.getConfig({})).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await saveRules(ctx, null, [], platform);
    expect((await mtls.getConfig({})).payload.case).toBe("snapshot");
  });
  it("accounts exact NIC counters through authenticated heartbeats and keeps reporting after a quota removes scheduling", async () => {
    const { mtls, nodeId } = await enroll("nic-accounting");
    const bootId = "11111111-1111-4111-8111-111111111111",
      base = 9007199254740993000n;
    const at = Date.now() - 10_000;
    const report = (tick: number, delta: bigint) =>
      mtls.reportStatus({
        dataPlaneHealthy: true,
        metrics: {
          network: {
            bootId,
            sampledAt: timestampFromDate(new Date(at + tick * 1000)),
            interfaces: [{ name: "eth0", bytesReceived: base + delta, bytesSent: delta }],
          },
        },
      });
    await report(0, 0n);
    await saveNodeTrafficLimit(
      ctx.db,
      { id: nodeId, bytesLimit: "10", interfaces: [], reset: false },
      actor,
    );
    await report(1, 5n);
    const [held] = await ctx.db.select().from(schema.node).where(eq(schema.node.id, nodeId));
    expect(held).toMatchObject({
      status: "disabled",
      trafficLimit: { bytesReceived: "5", bytesSent: "5" },
    });
    await report(2, 6n);
    const [after] = await ctx.db.select().from(schema.node).where(eq(schema.node.id, nodeId));
    expect(after?.trafficLimit).toMatchObject({ bytesReceived: "6", bytesSent: "6" });
  });

  it("06c/06d: gates JA3 policies, preserves history and limits observation to opted-in sites", async () => {
    const cluster = await ctx.db.transaction((tx) =>
      createClusterTx(tx, { name: "fingerprints", description: "" }, actor),
    );
    const old = [...AGENT_FEATURES, "rules-v1", "access-logs-v1", "ja4-v1"];
    const { mtls } = await enroll("fingerprints", {}, old, cluster.id);
    const { site } = await createSite(
      ctx.db,
      siteCreateInput.parse({
        clusterId: cluster.id,
        domains: ["ja3.test"],
        origins: [{ address: "origin.test" }],
      }),
      { actor, masterKey: ctx.masterKey },
    );
    const siteId = site.id;
    const ja3 = "ada70206e40642a3e4461f35503241d5";
    const rule = {
      name: "digest",
      enabled: true,
      phase: "ratelimit" as const,
      expression: "true",
      action: {
        kind: "rate_limit" as const,
        limit: 10,
        windowSeconds: 60,
        statusCode: 429 as const,
        key: "tls.ja3",
      },
    };
    await expect(saveRules(ctx, siteId, [rule], { actor })).rejects.toMatchObject({
      code: "NODE_CAPABILITY_REQUIRED",
    });
    await expect(
      saveRules(
        ctx,
        siteId,
        [{ ...rule, expression: 'tls.ja3 ne ""', action: { ...rule.action, key: "ip.src" } }],
        { actor },
      ),
    ).rejects.toMatchObject({ code: "NODE_CAPABILITY_REQUIRED" });
    await configureLogs(ctx, actor, { siteId, sampleRate: 10000, logJa3: true });
    const at = Date.now() - 120000;
    const log = {
      siteId,
      time: timestampFromDate(new Date(at)),
      clientIp: "192.0.2.1",
      method: "GET",
      host: "ja3.test",
      path: "/",
      status: 200,
      sampleRate: 10000,
      scheme: "https",
      ja3,
      ja3State: "present",
    };
    await mtls.reportLogs({ batchSequence: 1n, logs: [log] });
    const report = (supportedFeatures: string[]) =>
      mtls.reportStatus({ info: { supportedFeatures } });
    await report([...old, JA3_FEATURE]);
    await configureLogs(ctx, actor, { siteId, logJa3: false });
    const saved = await saveRules(
      ctx,
      siteId,
      [rule, { ...rule, name: "second", expression: 'tls.ja3 ne ""' }],
      { actor },
    );
    expect((await mtls.getConfig({})).payload).toMatchObject({
      case: "snapshot",
      value: { sites: [{ collectJa3: true, logJa3: false, aggregateJa3: false }] },
    });
    await expect(enroll("old-ja3", {}, old, cluster.id)).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });
    await mtls.reportLogs({ batchSequence: 2n, logs: [log] });
    const stats = {
      siteId,
      minute: log.time,
      requests: 100n,
      ja3States: { present: 80n, notApplicable: 10n, incomplete: 10n },
      topJa3: [
        { value: ja3, count: 10n },
        { value: "", count: 20n },
        ...Array.from({ length: 49 }, (_, i) => ({
          value: String(i).padStart(32, "0"),
          count: 1n,
        })),
      ],
    };
    await mtls.reportStatsV2({ batchSequence: 1n, stats: [stats] });
    await configureLogs(ctx, actor, { siteId, logJa3: true, aggregateJa3: true });
    await mtls.reportLogs({
      batchSequence: 3n,
      logs: [
        log,
        { ...log, scheme: "http" },
        { ...log, ja3: "bad" },
        { ...log, ja3State: "unsupported", httpVersion: "3" },
      ],
    });
    await mtls.reportStatsV2({ batchSequence: 2n, stats: [stats] });
    await mtls.reportStatsV2({
      batchSequence: 3n,
      stats: [
        {
          ...stats,
          topJa3: [
            { value: ja3, count: 10n },
            { value: "b".repeat(32), count: 1n },
            { value: "c".repeat(32), count: 1n },
          ],
        },
      ],
    });
    const dimensions = await statsDimensions(ctx.db, { siteId, range: "1h" });
    expect(dimensions.ja3).toMatchObject({
      samples: 200,
      coverage: 0.8,
      missingRate: 0.2,
      approximate: true,
      unsupportedNodes: 0,
    });
    expect(dimensions.ja3?.top).toHaveLength(50);
    expect(dimensions.ja3?.top[0]).toEqual({ key: ja3, requests: 20 });
    expect((await statsDimensions(ctx.db, { range: "1h" })).ja3).toBeNull();
    await rollupTraffic(ctx.db, new Date(Date.now() + 7200000));
    expect((await statsDimensions(ctx.db, { siteId, range: "7d" })).ja3).toEqual(dimensions.ja3);
    await report(old);
    await expect(mtls.getConfig({ baseRevision: 1n })).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });
    await expect(
      saveRules(ctx, siteId, [{ ...rule, id: saved[0]?.id, expression: "false" }], { actor }),
    ).rejects.toMatchObject({ code: "NODE_CAPABILITY_REQUIRED" });
    await saveRules(ctx, siteId, saved.slice(0, 1), { actor });
    await expect(mtls.getConfig({})).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await saveRules(ctx, siteId, [], { actor });
    await configureLogs(ctx, actor, { siteId, logJa3: false, aggregateJa3: false });
    expect((await mtls.getConfig({ baseRevision: 1n })).payload).toMatchObject({
      case: "diff",
      value: { upsertedSites: [{ collectJa3: false, logJa3: false, aggregateJa3: false }] },
    });
    const query = {
      siteId,
      from: new Date(at - 1000).toISOString(),
      to: new Date(at + 1000).toISOString(),
      limit: 100,
      path: "",
      ip: "",
    };
    const found = await queryLogs(ctx, query);
    expect(found.entries.map((e) => e.ja3State).sort()).toEqual([
      "disabled",
      "incomplete",
      "notApplicable",
      "present",
      "unsupported",
      "unsupported",
    ]);
    expect(found.entries.filter((e) => e.ja3 !== null)).toHaveLength(1);
    const filtered = await queryLogs(ctx, { ...query, ja3 });
    expect(filtered.entries).toHaveLength(1);
    expect(logsCsv(filtered.entries)).toContain(ja3);
    expect((await queryLogs(ctx, { ...query, ja3State: "unsupported" })).entries).toHaveLength(2);
  });

  it("gates streaming on enrollment and on mTLS snapshot and delta delivery", async () => {
    const cluster = await ctx.db.transaction((tx) =>
      createClusterTx(tx, { name: "streams", description: "" }, actor),
    );
    const supportedFeatures = [...AGENT_FEATURES, STREAM_POLICIES_FEATURE];
    const { mtls } = await enroll("stream", {}, supportedFeatures, cluster.id);
    const policy = {
      host: "chat.test",
      pathPrefix: "/events",
      methods: ["GET"],
      requestBuffering: true,
      responseBuffering: false,
      bypassCache: true,
      idleTimeoutSeconds: 120,
    };
    await createSite(
      ctx.db,
      siteCreateInput.parse({
        clusterId: cluster.id,
        domains: [policy.host],
        origins: [{ address: "origin.test" }],
        streamPolicies: [policy],
      }),
      { actor, masterKey: ctx.masterKey },
    );
    const snapshot = await mtls.getConfig({});
    expect(snapshot.payload).toMatchObject({
      case: "snapshot",
      value: { sites: [{ originPool: { streamPolicies: [policy] } }] },
    });
    expect((await mtls.getConfig({ baseRevision: 1n })).payload).toMatchObject({
      case: "diff",
      value: { upsertedSites: [{ originPool: { streamPolicies: [policy] } }] },
    });
    await expect(enroll("old", {}, AGENT_FEATURES, cluster.id)).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });
    await mtls.reportStatus({ info: { supportedFeatures: AGENT_FEATURES } });
    await expect(mtls.getConfig({})).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await mtls.reportStatus({ info: { supportedFeatures } });
    expect((await mtls.getConfig({})).payload.case).toBe("snapshot");
  });
});
