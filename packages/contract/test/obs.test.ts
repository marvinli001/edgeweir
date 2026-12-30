import { expect, it } from "vitest";
import { originInput, siteCreateInput } from "../src/schemas";

const obs = {
  bucket: "assets",
  region: "cn-north-4",
  credentialsAction: "replace",
  accessKeyId: "fixture",
  secretAccessKey: "fixture",
};
const origin = {
  kind: "obs",
  address: "assets.obs.cn-north-4.myhuaweicloud.com",
  scheme: "https",
  obs,
};
it("accepts only a verified virtual-hosted OBS target", () => {
  expect(originInput.parse(origin).port).toBe(443);
  for (const change of [
    { address: "other.test" },
    { port: 80 },
    { scheme: "http" },
    { sni: "other.test" },
    { hostHeader: "other.test" },
    { proxyProtocolVersion: 1 },
    { s3: { region: "test", accessKeyId: "x" } },
    { obs: { ...obs, prefix: "../" } },
    { obs: { ...obs, region: "invalid" } },
    { obs: { ...obs, securityToken: "x\ny" } },
  ])
    expect(originInput.safeParse({ ...origin, ...change }).success).toBe(false);
  const keep = {
    bucket: obs.bucket,
    region: obs.region,
    credentialsAction: "keep",
    originId: crypto.randomUUID(),
    credentialVersion: 1,
  };
  expect(originInput.safeParse({ ...origin, obs: keep }).success).toBe(true);
  expect(
    siteCreateInput.safeParse({ domains: ["obs.test"], origins: [{ ...origin, obs: keep }] })
      .success,
  ).toBe(false);
});
