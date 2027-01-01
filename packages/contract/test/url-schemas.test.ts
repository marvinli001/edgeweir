import { describe, expect, it } from "vitest";
import { alertChannelConfig, releaseBaseUrl } from "../src/index";

describe("URL fields", () => {
  it("reject a value that is not a URL instead of throwing", () => {
    expect(releaseBaseUrl.safeParse("abc").success).toBe(false);
    for (const kind of ["webhook", "dingtalk", "wecom", "slack", "discord", "teams"])
      expect(alertChannelConfig.safeParse({ kind, url: "abc" }).success).toBe(false);
  });

  it.each([
    ["slack", "hooks.slack.com/services/team/bot/fixture"],
    ["discord", "discord.com/api/webhooks/123/fixture"],
    [
      "teams",
      "example.api.powerplatform.com/powerautomate/automations/direct/workflows/one/triggers/manual/paths/invoke?sig=fixture",
    ],
    ["teams", "example.logic.azure.com/workflows/one/triggers/manual/paths/invoke?sig=fixture"],
  ])("restricts %s webhooks to the provider's HTTPS endpoint", (kind, endpoint) => {
    const accepts = (url: string) => alertChannelConfig.safeParse({ kind, url }).success;
    expect(accepts(`https://${endpoint}`)).toBe(true);
    expect(accepts(`http://${endpoint}`)).toBe(false);
    expect(accepts(`https://${endpoint.replace("/", ".example/")}`)).toBe(false);
    expect(accepts(`https://${endpoint.split("/")[0]}/`)).toBe(false);
  });

  it("requires a numeric X recipient and paired refresh credentials", () => {
    const config = { kind: "x", recipientId: "123", accessToken: "fixture" };
    expect(alertChannelConfig.safeParse(config).success).toBe(true);
    expect(alertChannelConfig.safeParse({ ...config, recipientId: "@name" }).success).toBe(false);
    expect(alertChannelConfig.safeParse({ ...config, refreshToken: "fixture" }).success).toBe(
      false,
    );
  });

  it("accept the URLs they are for", () => {
    expect(releaseBaseUrl.safeParse("https://mirror.example/releases").success).toBe(true);
    expect(
      alertChannelConfig.safeParse({ kind: "webhook", url: "https://hooks.example/a" }).success,
    ).toBe(true);
    expect(
      alertChannelConfig.safeParse({
        kind: "dingtalk",
        url: "https://oapi.dingtalk.com/robot/send?access_token=x",
      }).success,
    ).toBe(true);
    expect(
      alertChannelConfig.safeParse({ kind: "dingtalk", url: "https://hooks.example/a" }).success,
    ).toBe(false);
  });
});
