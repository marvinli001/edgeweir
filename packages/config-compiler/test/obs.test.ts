import { expect, it } from "vitest";
import { compileNodeConfig, decodeNodeConfig, encodeNodeConfig } from "../src/index";
import { protectedSite } from "./v130-models";

it("gates OBS and keeps only the reference on the wire", () => {
  const model = protectedSite("a", {});
  const obs = {
    bucket: "assets",
    region: "cn-north-4",
    prefix: "p/",
    defaultObject: "index",
    credentialId: "id",
    credentialVersion: 3,
  };
  const site = {
    ...model,
    originPool: {
      ...model.originPool,
      origins: model.originPool.origins.map((o) => ({
        ...o,
        obs,
        address: "assets.obs.cn-north-4.myhuaweicloud.com",
        sni: "",
        hostHeader: "",
      })),
    },
  };
  const cfg = decodeNodeConfig(
    encodeNodeConfig(compileNodeConfig({ clusterId: "c", sites: [site] }, 1n)),
  );
  expect(cfg.requiredFeatures).toContain("origin-obs-v1");
  expect(cfg.sites[0]?.originPool?.origins[0]?.obs).toMatchObject({
    ...obs,
    credentialVersion: 3n,
  });
});
