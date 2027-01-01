import { createHmac } from "node:crypto";
import { type AlertChannelConfig, alertChannelInput } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createAlertChannel } from "../../src/server/services/alerts";
import {
  channelBinding,
  deliverNotification,
} from "../../src/server/services/notification-delivery";
import { createTestContext } from "./helpers";

const transport = vi.hoisted(() => ({
  outboundPost: vi.fn(),
  calls: [] as { url: string; body: Record<string, unknown> }[],
  reply: { ok: true, errcode: 0 } as Record<string, unknown>,
}));
vi.mock("../../src/server/lib/outbound", () => ({
  outboundPost: transport.outboundPost,
  postNotification: async (_app: unknown, url: string, body: Record<string, unknown>) => {
    transport.calls.push({ url, body });
    return transport.reply;
  },
  outboundAddress: vi.fn(),
}));
describe("notification provider protocols without external messages", async () => {
  const { ctx, client } = await createTestContext();
  afterAll(() => client.close());
  const create = async (config: AlertChannelConfig) => {
    const created = await createAlertChannel(
      ctx,
      alertChannelInput.parse({ name: "fixture", locale: "en", config }),
      { type: "system", id: "" },
    );
    const [row] = await ctx.db
      .select()
      .from(schema.alertChannel)
      .where(eq(schema.alertChannel.id, created.id));
    if (!row) throw new Error("missing channel");
    return row;
  };
  const send = async (config: AlertChannelConfig, siteName = "fixture") =>
    deliverNotification(ctx, await create(config), {
      id: crypto.randomUUID(),
      siteId: null,
      siteName,
      kind: "test",
      status: "firing",
      occurredAt: new Date().toISOString(),
    });
  it("escapes Slack control sequences and disables link previews", async () => {
    const url = "https://hooks.slack.com/services/team/bot/fixture";
    await send({ kind: "slack", url }, "<!channel> & ops");
    expect(transport.calls.at(-1)).toMatchObject({
      url,
      body: {
        text: expect.stringContaining("&lt;!channel&gt; &amp; ops"),
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
      },
    });
  });
  it("requires a Discord message ID and prevents mentions", async () => {
    const url = "https://discord.com/api/webhooks/123/fixture?thread_id=456";
    transport.reply = { id: "789" };
    await send({ kind: "discord", url }, "@everyone");
    expect(transport.calls.at(-1)).toMatchObject({
      url: `${url}&wait=true`,
      body: { content: expect.stringContaining("@everyone"), allowed_mentions: { parse: [] } },
    });
    transport.reply = { ok: true, errcode: 0 };
    await expect(send({ kind: "discord", url })).rejects.toThrow("rejected");
  });
  it("posts an Adaptive Card to the signed Teams workflow URL", async () => {
    const url =
      "https://example.api.powerplatform.com/powerautomate/automations/direct/workflows/abc/triggers/manual/paths/invoke?sig=fixture";
    await send({ kind: "teams", url });
    expect(transport.calls.at(-1)).toMatchObject({
      url,
      body: {
        type: "message",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: {
              type: "AdaptiveCard",
              body: [{ type: "TextBlock", text: expect.stringContaining("/alerts"), wrap: true }],
            },
          },
        ],
      },
    });
  });
  it("sends X DMs only, rotating encrypted credentials once after a 401", async () => {
    const row = await create({
      kind: "x",
      accessToken: "expired",
      recipientId: "123",
      refreshToken: "old",
      clientId: "client",
    });
    const post = transport.outboundPost;
    post
      .mockResolvedValueOnce({ status: 401 })
      .mockResolvedValueOnce({
        status: 200,
        body: Buffer.from(JSON.stringify({ access_token: "new-access", refresh_token: "rotated" })),
      })
      .mockResolvedValueOnce({ status: 201, body: Buffer.from('{"data":{"dm_event_id":"1"}}') });
    await deliverNotification(ctx, row, {
      id: crypto.randomUUID(),
      siteId: null,
      siteName: "fixture",
      kind: "test",
      status: "firing",
      occurredAt: new Date().toISOString(),
    });
    const dm = "https://api.x.com/2/dm_conversations/with/123/messages";
    expect(post.mock.calls.map((call) => call[1])).toEqual([
      dm,
      "https://api.x.com/2/oauth2/token",
      dm,
    ]);
    expect(post.mock.calls[1]?.[2].toString()).toContain("refresh_token=old");
    expect(post.mock.calls[2]?.[3].authorization).toBe("Bearer new-access");
    expect(JSON.parse(post.mock.calls[2]?.[2].toString()).text).toContain("fixture");
    const [updated] = await ctx.db
      .select()
      .from(schema.alertChannel)
      .where(eq(schema.alertChannel.id, row.id));
    if (!updated) throw new Error("missing channel");
    const opened = ctx.masterKey.open(JSON.parse(updated.configEnvelope), channelBinding(row.id));
    expect(JSON.parse(opened.toString())).toMatchObject({
      accessToken: "new-access",
      refreshToken: "rotated",
    });
  });
  it("rejects an X response without a DM event", async () => {
    transport.outboundPost.mockResolvedValueOnce({ status: 200, body: Buffer.from("{}") });
    await expect(send({ kind: "x", recipientId: "123", accessToken: "fixture" })).rejects.toThrow(
      "rejected",
    );
  });
  it("signs DingTalk requests with the configured secret and timestamp", async () => {
    await send({
      kind: "dingtalk",
      url: "https://oapi.dingtalk.com/robot/send?access_token=fixture",
      secret: "SEC-fixture",
    });
    const call = transport.calls.at(-1);
    if (!call) throw new Error("no request");
    const url = new URL(call.url),
      timestamp = url.searchParams.get("timestamp");
    expect(timestamp).toMatch(/^\d+$/);
    expect(url.searchParams.get("sign")).toBe(
      createHmac("sha256", "SEC-fixture").update(`${timestamp}\nSEC-fixture`).digest("base64"),
    );
    expect(call.body.msgtype).toBe("text");
  });
  it("sends WeCom text and checks the provider error code", async () => {
    await send({
      kind: "wecom",
      url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture",
    });
    expect(transport.calls.at(-1)?.body.msgtype).toBe("text");
    transport.reply = { errcode: 40001 };
    await expect(
      send({ kind: "wecom", url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture" }),
    ).rejects.toThrow("rejected");
    transport.reply = { ok: true, errcode: 0 };
  });
  it("sends Telegram text without link previews or paid broadcasts", async () => {
    await send({
      kind: "telegram",
      token: "123456:abcdefghijklmnopqrstuvwxyz",
      chatId: "-100123456",
    });
    const call = transport.calls.at(-1);
    expect(call?.url).toBe(
      "https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwxyz/sendMessage",
    );
    expect(call?.body).toMatchObject({
      chat_id: "-100123456",
      link_preview_options: { is_disabled: true },
    });
    expect(call?.body).not.toHaveProperty("allow_paid_broadcast");
  });
});
