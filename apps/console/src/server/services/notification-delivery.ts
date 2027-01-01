import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import {
  type AlertChannelConfig,
  type AlertEventKind,
  alertChannelConfig,
  smtpInput,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import * as z from "zod";
import { m } from "../../web/paraglide/messages.js";
import type { AppContext } from "../lib/context";
import { outboundAddress, outboundPost, postNotification, withinDeadline } from "../lib/outbound";
import { defineSetting } from "./settings";
import { reserveSmsSend, sendSms } from "./sms";

export const SMTP_KEY = "notification_smtp";
export const smtpBinding = { purpose: "system_setting.notification_smtp", recordId: SMTP_KEY };
export const channelBinding = (id: string) => ({
  purpose: "alert_channel.config_envelope",
  recordId: id,
});
/** An email channel delivers nothing until the SMTP settings are saved. */
export class SmtpNotConfiguredError extends Error {
  constructor() {
    super("SMTP not configured");
  }
}
export type Notification = {
  id: string;
  siteId: string | null;
  siteName: string;
  kind: AlertEventKind | "test";
  status: "firing" | "resolved";
  occurredAt: string;
  resourceId?: string;
};
/** The SMTP settings, sealed with smtpBinding into one envelope (JSON text); empty until saved. */
export const smtpSetting = defineSetting({
  key: SMTP_KEY,
  schema: z.object({ envelope: z.string() }),
  defaults: { envelope: "" },
  auditAction: "alert.smtp_update",
});
export async function loadSmtp(app: AppContext) {
  const { envelope } = await smtpSetting.read(app.db);
  if (!envelope) return null;
  return smtpInput.parse(
    JSON.parse(app.masterKey.open(JSON.parse(envelope), smtpBinding).toString("utf8")),
  );
}
function usageMetricLabel(metric: string, locale: "zh-CN" | "en") {
  const label = {
    bytes: m.usage_guard_metric_bytes,
    requests: m.usage_guard_metric_requests,
    bandwidth: m.usage_guard_metric_bandwidth,
  }[metric];
  return label ? label({}, { locale }) : "";
}
type Channel = typeof schema.alertChannel.$inferSelect;
type XConfig = Extract<AlertChannelConfig, { kind: "x" }>;

async function sendXMessage(app: AppContext, channel: Channel, config: XConfig, text: string) {
  const signal = AbortSignal.timeout(10000);
  const send = (token: string) =>
    outboundPost(
      app,
      `https://api.x.com/2/dm_conversations/with/${config.recipientId}/messages`,
      Buffer.from(JSON.stringify({ text })),
      { "content-type": "application/json", authorization: `Bearer ${token}` },
      signal,
    );
  let response = await send(config.accessToken);
  const { clientId, clientSecret, refreshToken } = config;
  if (response.status === 401 && refreshToken && clientId) {
    // X rotates refresh tokens. Serialize exchanges against tests, deliveries and channel edits.
    const token = await app.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(schema.alertChannel)
        .where(eq(schema.alertChannel.id, channel.id))
        .for("update");
      if (current?.configEnvelope !== channel.configEnvelope) throw new Error("channel changed");
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      });
      const result = await outboundPost(
        app,
        "https://api.x.com/2/oauth2/token",
        Buffer.from(form.toString()),
        {
          "content-type": "application/x-www-form-urlencoded",
          ...(clientSecret
            ? {
                authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
              }
            : {}),
        },
        signal,
      );
      if (result.status !== 200) throw new Error("X token refresh failed");
      const data = JSON.parse(result.body.toString());
      const updated = alertChannelConfig.parse({
        ...config,
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? refreshToken,
      });
      if (updated.kind !== "x") throw new Error("invalid X configuration");
      const sealed = app.masterKey.seal(JSON.stringify(updated), channelBinding(channel.id));
      await tx
        .update(schema.alertChannel)
        .set({ configEnvelope: JSON.stringify(sealed) })
        .where(eq(schema.alertChannel.id, channel.id));
      return updated.accessToken;
    });
    response = await send(token);
  }
  if (
    response.status < 200 ||
    response.status >= 300 ||
    !JSON.parse(response.body.toString())?.data?.dm_event_id
  )
    throw new Error("X rejected notification");
}

export async function deliverNotification(app: AppContext, channel: Channel, event: Notification) {
  const config = alertChannelConfig.parse(
    JSON.parse(
      app.masterKey
        .open(JSON.parse(channel.configEnvelope), channelBinding(channel.id))
        .toString("utf8"),
    ),
  );
  if (config.kind !== channel.kind) throw new Error("channel envelope metadata mismatch");
  const locale = channel.locale === "en" ? "en" : "zh-CN";
  const kind = {
    node_offline: m.alert_kind_node_offline,
    certificate_expiring: m.alert_kind_certificate_expiring,
    origin_unavailable: m.alert_kind_origin_unavailable,
    high_5xx: m.alert_kind_high_5xx,
    cc_mitigation: m.alert_kind_cc_mitigation,
    usage_warning: m.alert_kind_usage_warning,
    usage_limit: m.alert_kind_usage_limit,
    node_clock_skew: m.alert_kind_node_clock_skew,
    config_rollout_failed: m.alert_kind_config_rollout_failed,
    config_rollout_no_canary: m.alert_kind_config_rollout_no_canary,
    config_rule_invalid: m.alert_kind_config_rule_invalid,
    dns_mass_removal_blocked: m.alert_kind_dns_mass_removal_blocked,
    scheduling_action: m.alert_kind_scheduling_action,
    certificate_unloadable: m.alert_kind_certificate_unloadable,
    dns_reconcile_failed: m.alert_kind_dns_reconcile_failed,
    probe_source_stale: m.alert_kind_probe_source_stale,
    test: m.alert_test_message,
  }[event.kind]({}, { locale });
  // Usage protection names the metric (the resource).
  const metric =
    (event.kind === "usage_warning" || event.kind === "usage_limit") && event.resourceId
      ? usageMetricLabel(event.resourceId, locale)
      : "";
  const status =
    event.status === "resolved"
      ? m.alert_recovered({}, { locale })
      : metric
        ? m.alert_usage_event({ kind, metric }, { locale })
        : kind;
  if (config.kind === "aliyun_sms" || config.kind === "tencent_sms") {
    await reserveSmsSend(app, channel.id, config);
    await sendSms(app, config, {
      site: event.siteName,
      alert: metric ? m.alert_usage_event({ kind, metric }, { locale }) : kind,
      status:
        event.status === "resolved"
          ? m.alert_recovered({}, { locale })
          : m.alert_firing({}, { locale }),
    });
    return;
  }
  const site = event.siteName.replace(/[\r\n\0]/g, " ").slice(0, 100);
  const url = new URL(
    event.siteId
      ? `/sites/${event.siteId}`
      : event.kind === "dns_mass_removal_blocked" || event.kind === "dns_reconcile_failed"
        ? "/dns"
        : event.kind === "certificate_unloadable"
          ? "/certificates"
          : event.kind === "test"
            ? "/alerts"
            : "/clusters",
    app.env.EDGEWEIR_PUBLIC_URL,
  ).toString();
  const text = m.alert_notice_body(
    { site, event: status, time: event.occurredAt, url },
    { locale },
  );
  if (config.kind === "email") {
    const smtp = await loadSmtp(app);
    if (!smtp?.password) throw new SmtpNotConfiguredError();
    const signal = AbortSignal.timeout(10000);
    const address = await withinDeadline(outboundAddress(app, smtp.host), signal);
    const ca = smtp.ca
      ? smtp.ca
      : app.env.EDGEWEIR_SMTP_CA_FILE
        ? await withinDeadline(readFile(app.env.EDGEWEIR_SMTP_CA_FILE), signal)
        : undefined;
    signal.throwIfAborted();
    const transport = nodemailer.createTransport({
      host: address.address,
      port: smtp.port,
      secure: smtp.secure,
      requireTLS: !smtp.secure,
      name: "edgeweir",
      auth: { user: smtp.username, pass: smtp.password },
      tls: {
        servername: isIP(address.servername) ? undefined : address.servername,
        rejectUnauthorized: true,
        ...(ca ? { ca } : {}),
      },
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    try {
      await withinDeadline(
        transport.sendMail({
          from: smtp.from,
          to: config.to,
          subject: m.alert_notice_subject({ site, event: status }, { locale }),
          text,
          messageId: `<${event.id}@${new URL(app.env.EDGEWEIR_PUBLIC_URL).hostname}>`,
        }),
        signal,
      );
    } finally {
      transport.close();
    }
    return;
  }
  if (config.kind === "webhook") {
    await postNotification(app, config.url, { ...event, text, url }, config.bearer);
    return;
  }
  if (config.kind === "slack") {
    await postNotification(app, config.url, {
      text: text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    return;
  }
  if (config.kind === "discord") {
    const target = new URL(config.url);
    target.searchParams.set("wait", "true");
    const response = (await postNotification(app, target.toString(), {
      content: text,
      allowed_mentions: { parse: [] },
      flags: 4, // SUPPRESS_EMBEDS
    })) as { id?: string } | null;
    if (!response?.id) throw new Error("Discord rejected notification");
    return;
  }
  if (config.kind === "teams") {
    await postNotification(app, config.url, {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            type: "AdaptiveCard",
            version: "1.2",
            body: [{ type: "TextBlock", text, wrap: true }],
          },
        },
      ],
    });
    return;
  }
  if (config.kind === "x") return sendXMessage(app, channel, config, text);
  if (config.kind === "telegram") {
    const response = (await postNotification(
      app,
      `https://api.telegram.org/bot${config.token}/sendMessage`,
      { chat_id: config.chatId, text, link_preview_options: { is_disabled: true } },
    )) as { ok?: boolean } | null;
    if (!response?.ok) throw new Error("Telegram rejected notification");
    return;
  }
  const target = new URL(config.url);
  if (config.kind === "dingtalk" && config.secret) {
    const timestamp = String(Date.now());
    const signature = createHmac("sha256", config.secret)
      .update(`${timestamp}\n${config.secret}`)
      .digest("base64");
    target.searchParams.set("timestamp", timestamp);
    target.searchParams.set("sign", signature);
  }
  const response = (await postNotification(app, target.toString(), {
    msgtype: "text",
    text: { content: text },
  })) as { errcode?: number } | null;
  if (response?.errcode !== 0) throw new Error("notification provider rejected message");
}
