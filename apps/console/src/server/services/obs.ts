import { createHmac } from "node:crypto";
import https from "node:https";
import { OBS_REGIONS, obsHost } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, eq } from "drizzle-orm";
import type { AppContext } from "../lib/context";
import type { MasterKey } from "../lib/envelope";
import { fail } from "../lib/errors";
import { outboundAddress, withinDeadline } from "../lib/outbound";

export const obsSecretBinding = (recordId: string) => ({
  purpose: "origin.obs_secret_envelope",
  recordId,
});

export function openObs(key: MasterKey, row: typeof schema.origin.$inferSelect, siteId: string) {
  if (
    !row.obsSecretEnvelope ||
    !row.obs ||
    !OBS_REGIONS.some((r) => r === row.obs?.region) ||
    row.address !== obsHost(row.obs.bucket, row.obs.region)
  )
    fail("OBS_INVALID", "Invalid OBS target");
  const value = JSON.parse(
    key.open(JSON.parse(row.obsSecretEnvelope), obsSecretBinding(row.id)).toString("utf8"),
  ) as {
    siteId: string;
    address: string;
    accessKeyId: string;
    secretAccessKey: string;
    securityToken: string;
  };
  if (value.siteId !== siteId || value.address !== row.address)
    fail("OBS_INVALID", "Invalid OBS credential binding");
  return {
    accessKeyId: value.accessKeyId,
    secretAccessKey: value.secretAccessKey,
    securityToken: value.securityToken,
  };
}

const nextCheck = new Map<string, number>();
export async function verifyObs(app: AppContext, input: { id: string; originId: string }) {
  const [found] = await app.db
    .select({ row: schema.origin })
    .from(schema.origin)
    .innerJoin(schema.originPool, eq(schema.originPool.id, schema.origin.poolId))
    .where(and(eq(schema.originPool.siteId, input.id), eq(schema.origin.id, input.originId)));
  if (!found?.row.obs) fail("SITE_NOT_FOUND", "OBS origin not found");
  const { bucket, prefix, defaultObject } = found.row.obs;
  if (!defaultObject) fail("OBS_INVALID", "Set a default object before checking");
  const now = Date.now();
  for (const [id, until] of nextCheck) if (until <= now) nextCheck.delete(id);
  if (nextCheck.has(input.id)) fail("OBS_RATE_LIMITED", "Check again later");
  nextCheck.set(input.id, now + 15000);
  const { accessKeyId, secretAccessKey, securityToken } = openObs(
    app.masterKey,
    found.row,
    input.id,
  );
  const host = found.row.address;
  const key = prefix + defaultObject;
  try {
    const signal = AbortSignal.timeout(5000);
    const ip = await withinDeadline(outboundAddress(app, host), signal);
    const date = new Date().toUTCString();
    const canonical =
      "HEAD\n\n\n" +
      date +
      "\n" +
      (securityToken ? "x-obs-security-token:" + securityToken + "\n" : "") +
      "/" +
      bucket +
      "/" +
      key;
    const signature = createHmac("sha1", secretAccessKey).update(canonical).digest("base64");
    const { status, code, region } = await new Promise<{
      status: number;
      code: unknown;
      region: unknown;
    }>((resolve, reject) => {
      const req = https.request(
        {
          method: "HEAD",
          agent: false,
          signal,
          hostname: ip.address,
          servername: host,
          rejectUnauthorized: true,
          path: "/" + key.split("/").map(encodeURIComponent).join("/"),
          headers: {
            host,
            date,
            authorization: "OBS " + accessKeyId + ":" + signature,
            ...(securityToken ? { "x-obs-security-token": securityToken } : {}),
          },
        },
        (res) => {
          res.resume();
          resolve({
            status: res.statusCode ?? 0,
            code: res.headers["x-obs-error-code"],
            region: res.headers["x-obs-bucket-region"],
          });
        },
      );
      req.on("error", reject).end();
    });
    const result =
      status === 200
        ? "ok"
        : code === "RequestTimeTooSkewed"
          ? "clock"
          : code === "ExpiredToken"
            ? "expired"
            : (region && region !== found.row.obs.region) || status === 301
              ? "region"
              : status >= 300 && status < 400
                ? "redirect"
                : status === 404
                  ? "missing"
                  : status === 403 || status === 401
                    ? "denied"
                    : "unavailable";
    return { status, result } as const;
  } catch {
    return { status: 0, result: "unavailable" } as const;
  }
}
