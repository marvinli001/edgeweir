import {
  type AlertChannelConfig,
  type AlertKind,
  type AlertPolicy,
  alertChannelConfig,
  alertKind,
  alertPolicy,
} from "@edgeweir/contract";
import { Add01Icon, Mail01Icon, WebhookIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as React from "react";
import aliyunLogo from "@/assets/alert-channels/aliyun.svg";
import dingtalkLogo from "@/assets/alert-channels/dingtalk.svg";
import discordLogo from "@/assets/alert-channels/discord.svg";
import slackLogo from "@/assets/alert-channels/slack.svg";
import teamsLogo from "@/assets/alert-channels/teams.svg";
import telegramLogo from "@/assets/alert-channels/telegram.svg";
import tencentLogo from "@/assets/alert-channels/tencent.svg";
import wecomLogo from "@/assets/alert-channels/wecom.svg";
import xLogo from "@/assets/alert-channels/x.svg";
import { AlertActivityCard, alertLabel } from "@/components/alert-activity";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { DropdownMenuItem } from "@/components/arc/dropdown-menu/dropdown-menu";
import { Input } from "@/components/arc/input/input";
import { FormDialog } from "@/components/form-dialog";
import { FormSelect, type Option } from "@/components/form-select";
import { Field, FieldLabel } from "@/components/layout/form";
import {
  Panel,
  PanelAction,
  PanelColumns,
  PanelContent,
  PanelHeader,
  PanelStack,
  PanelTitle,
} from "@/components/layout/panel";
import { enterDelay, Page } from "@/components/page";
import { ItemMenu } from "@/components/row-menu";
import { SettingsCard } from "@/components/settings-card";
import { NumberField, SwitchField } from "@/components/site/fields";
import { SiteMultiSelect } from "@/components/site-multi-select";
import { SmtpSettings } from "@/components/smtp-settings";
import { EmptyState, type QueryResult, QueryView } from "@/components/states";
import { StatusDot } from "@/components/status-dot";
import { type DialogProps, useDialogState } from "@/hooks/use-dialog-state";
import { m } from "@/lib/i18n";
import { splitList } from "@/lib/lists";
import { client, errorMessage, orpc } from "@/lib/orpc";
import { rowActivationHandlers, rowClickable, rowLink, rowLinkButton } from "@/lib/row-link";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

type EditableChannel = {
  id: string;
  name: string;
  kind: string;
  platform: boolean;
  locale: "zh-CN" | "en";
};
type Channel = EditableChannel & { enabled: boolean; lastError?: string | null };

export const Route = createFileRoute("/_app/alerts")({ component: AlertsPage });
const kindLabel = (kind: AlertChannelConfig["kind"]) =>
  ({
    webhook: m.alert_channel_webhook,
    email: m.alert_channel_email,
    slack: m.alert_channel_slack,
    discord: m.alert_channel_discord,
    teams: m.alert_channel_teams,
    x: m.alert_channel_x,
    dingtalk: m.alert_channel_dingtalk,
    wecom: m.alert_channel_wecom,
    telegram: m.alert_channel_telegram,
    aliyun_sms: m.alert_channel_aliyun_sms,
    tencent_sms: m.alert_channel_tencent_sms,
  })[kind]();
const channelLogos = {
  slack: slackLogo,
  discord: discordLogo,
  teams: teamsLogo,
  telegram: telegramLogo,
  x: xLogo,
  dingtalk: dingtalkLogo,
  wecom: wecomLogo,
  aliyun_sms: aliyunLogo,
  tencent_sms: tencentLogo,
};

function ChannelIcon({ kind }: { kind: AlertChannelConfig["kind"] }) {
  if (kind === "email" || kind === "webhook")
    return (
      <HugeiconsIcon
        icon={kind === "email" ? Mail01Icon : WebhookIcon}
        strokeWidth={2}
        className="size-4 shrink-0"
        aria-hidden="true"
      />
    );
  return (
    <img
      src={channelLogos[kind]}
      alt=""
      className={cn("size-4 shrink-0", kind === "x" && "dark:invert")}
    />
  );
}

type ConfigField = {
  name: string;
  label: () => string;
  /** secret: a password input; list: split on spaces and commas; number: the default shown. */
  type?: "secret" | "list" | "number";
  optional?: boolean;
  initial?: number;
};
const smsFields = (maxParamLength: number): ConfigField[] => [
  { name: "phoneNumbers", label: m.alert_phone_numbers, type: "list" },
  {
    name: "maxParamLength",
    label: m.alert_sms_param_length,
    type: "number",
    initial: maxParamLength,
  },
  { name: "hourlyLimit", label: m.alert_sms_hourly_limit, type: "number", initial: 10 },
  { name: "dailyLimit", label: m.alert_sms_daily_limit, type: "number", initial: 50 },
];
const endpointField: ConfigField = { name: "url", label: m.alert_endpoint };
const CONFIG_FIELDS: Record<AlertChannelConfig["kind"], ConfigField[]> = {
  email: [{ name: "to", label: m.alert_recipients, type: "list" }],
  webhook: [
    endpointField,
    { name: "bearer", label: m.alert_bearer, type: "secret", optional: true },
  ],
  slack: [{ ...endpointField, type: "secret" }],
  discord: [{ ...endpointField, type: "secret" }],
  teams: [{ name: "url", label: m.alert_teams_endpoint, type: "secret" }],
  telegram: [
    { name: "token", label: m.alert_bot_token, type: "secret" },
    { name: "chatId", label: m.alert_chat_id },
  ],
  x: [
    { name: "recipientId", label: m.alert_x_recipient },
    { name: "accessToken", label: m.alert_x_access_token, type: "secret" },
    { name: "refreshToken", label: m.alert_x_refresh_token, type: "secret", optional: true },
    { name: "clientId", label: m.alert_x_client_id, optional: true },
    { name: "clientSecret", label: m.alert_x_client_secret, type: "secret", optional: true },
  ],
  dingtalk: [
    endpointField,
    { name: "secret", label: m.alert_signing_secret, type: "secret", optional: true },
  ],
  wecom: [endpointField],
  aliyun_sms: [
    { name: "accessKeyId", label: m.alert_access_key_id },
    { name: "accessKeySecret", label: m.alert_access_key_secret, type: "secret" },
    { name: "signName", label: m.alert_sms_sign_name },
    { name: "templateCode", label: m.alert_sms_template_code },
    ...smsFields(35),
  ],
  tencent_sms: [
    { name: "secretId", label: m.alert_secret_id },
    { name: "secretKey", label: m.alert_secret_key, type: "secret" },
    { name: "sdkAppId", label: m.alert_sdk_app_id },
    { name: "signName", label: m.alert_sms_sign_name },
    { name: "templateId", label: m.alert_sms_template_id },
    ...smsFields(6),
  ],
};
const CHANNEL_KINDS = Object.keys(CONFIG_FIELDS) as AlertChannelConfig["kind"][];
/** The channel's last delivery error: a lower-case code, an SMS refusal with the provider's code. */
function channelError(code: string) {
  if (code === "alert_smtp_not_configured") return m.error_alert_smtp_not_configured();
  if (code === "alert_rate_limited") return m.error_alert_rate_limited();
  if (code.startsWith("alert_sms_rejected:"))
    return m.error_alert_sms_rejected({ code: code.slice("alert_sms_rejected:".length) });
  return m.error_alert_send_failed();
}

/** Channels and their mail server, site subscriptions, thresholds and alerts on one page. */
function AlertsPage() {
  const channels = useQuery(
    orpc.alerts.channels.queryOptions({ refetchInterval: 15000, meta: { background: true } }),
  );
  return (
    <Page title={m.alert_title()}>
      <PanelColumns>
        <PanelStack>
          <ChannelsCard channels={channels} />
          <SmtpSettings className="animate-enter" style={{ animationDelay: "60ms" }} />
        </PanelStack>
        <PanelStack>
          <SubscriptionsCard channels={channels.data ?? []} />
          <PolicyCard />
          <AlertActivityCard />
        </PanelStack>
      </PanelColumns>
    </Page>
  );
}

function ChannelsCard({ channels }: { channels: QueryResult<Channel[]> }) {
  const dialog = useDialogState<EditableChannel | "new">();
  const mutation = useMutation({
    mutationFn: async (input: {
      action: "toggle" | "test" | "delete";
      id: string;
      enabled?: boolean;
    }) => {
      if (input.action === "test") await client.alerts.testChannel({ id: input.id });
      else if (input.action === "delete") await client.alerts.deleteChannel({ id: input.id });
      else await client.alerts.updateChannel({ id: input.id, enabled: input.enabled });
    },
    meta: { invalidates: [orpc.alerts.key()], success: m.common_saved },
  });
  const run = (action: "toggle" | "test" | "delete", id: string, enabled?: boolean) =>
    mutation.mutateAsync({ action, id, enabled });
  const act = (action: "toggle" | "test", id: string, enabled?: boolean) =>
    run(action, id, enabled).catch((e: unknown) => toast.error(errorMessage(e)));
  return (
    <Panel className="animate-enter">
      <PanelHeader>
        <PanelTitle>{m.alert_channels_title()}</PanelTitle>
        <PanelAction>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => dialog.show("new")}
            data-testid="alert-channel-create"
          >
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
            {m.alert_channel_add()}
          </Button>
        </PanelAction>
      </PanelHeader>
      <PanelContent>
        <QueryView query={channels} empty={<EmptyState compact title={m.alert_no_channels()} />}>
          {(list) => (
            <ul className="divide-y">
              {list.map((channel, index) => (
                <li
                  key={channel.id}
                  className={cn(
                    "-mx-3 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5 rounded-md px-3 py-3 animate-enter",
                    rowClickable,
                  )}
                  style={enterDelay(index)}
                  data-testid="alert-channel"
                  {...rowActivationHandlers}
                >
                  <span className="grid size-9 place-items-center rounded-md text-muted-foreground faint-well">
                    <ChannelIcon kind={channel.kind as AlertChannelConfig["kind"]} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      <button
                        type="button"
                        className={cn(
                          rowLinkButton,
                          "min-w-0 font-medium [overflow-wrap:anywhere]",
                        )}
                        onClick={() => dialog.show(channel)}
                        {...rowLink}
                      >
                        {channel.name}
                      </button>
                      <StatusDot tone={channel.enabled ? "good" : "idle"}>
                        <span className="text-xs text-muted-foreground">
                          {channel.enabled ? m.rules_on() : m.rules_off()}
                        </span>
                      </StatusDot>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-muted-foreground">
                        {kindLabel(channel.kind as AlertChannelConfig["kind"])}
                      </span>
                      {channel.platform ? (
                        <Badge size="sm" tone="neutral">
                          {m.alert_platform_scope()}
                        </Badge>
                      ) : null}
                      {channel.lastError ? (
                        <Badge
                          size="sm"
                          tone="danger"
                          className="h-auto min-h-5 max-w-full shrink whitespace-normal [overflow-wrap:anywhere]"
                        >
                          {channelError(channel.lastError)}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <ItemMenu
                    testId="alert-channel-actions"
                    remove={{
                      title: m.common_delete(),
                      note: channel.name,
                      onConfirm: () => run("delete", channel.id),
                    }}
                  >
                    <DropdownMenuItem
                      disabled={mutation.isPending}
                      onClick={() => void act("test", channel.id)}
                      data-testid="alert-channel-test"
                    >
                      {m.alert_test_send()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={mutation.isPending}
                      onClick={() => void act("toggle", channel.id, !channel.enabled)}
                    >
                      {channel.enabled ? m.alert_disable() : m.alert_enable()}
                    </DropdownMenuItem>
                  </ItemMenu>
                </li>
              ))}
            </ul>
          )}
        </QueryView>
      </PanelContent>
      {dialog.value ? (
        <ChannelDialog
          key={dialog.key}
          initial={dialog.value === "new" ? undefined : dialog.value}
          open={dialog.open}
          onOpenChange={dialog.onOpenChange}
        />
      ) : null}
    </Panel>
  );
}

type Subscription = {
  id: string;
  channelId: string;
  channelName: string;
  kinds: AlertKind[];
  enabled: boolean;
  allSites: boolean;
  sites: { id: string; name: string }[];
};
/** Site badges a subscription row shows before "+N". */
const SITE_BADGES = 6;

/** Site alerts go to the channel a subscription covers them with (and to every-alert channels). */
function SubscriptionsCard({ channels }: { channels: Channel[] }) {
  const subscriptions = useQuery(orpc.alerts.subscriptions.queryOptions());
  const dialog = useDialogState<Subscription | "new">();
  const queries = useQueryClient();
  // One subscription per channel: the others are edited from their row.
  const channelIcon = (id: string) => {
    const kind = channels.find((c) => c.id === id)?.kind;
    return kind && <ChannelIcon kind={kind as AlertChannelConfig["kind"]} />;
  };
  const available = channels.filter(
    (c) => c.enabled && !subscriptions.data?.some((sub) => sub.channelId === c.id),
  );
  const editing = dialog.value && dialog.value !== "new" ? dialog.value : undefined;
  const choices = editing ? [{ id: editing.channelId, name: editing.channelName }] : available;
  return (
    <Panel className="animate-enter" style={{ animationDelay: "120ms" }}>
      <PanelHeader>
        <PanelTitle>{m.alert_subscriptions_title()}</PanelTitle>
        <PanelAction>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => dialog.show("new")}
            disabled={!subscriptions.data || !available.length}
            data-testid="alert-subscribe"
          >
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
            {m.alert_subscribe()}
          </Button>
        </PanelAction>
      </PanelHeader>
      <PanelContent>
        <QueryView
          query={subscriptions}
          empty={
            <EmptyState
              compact
              title={
                available.length ? m.alert_no_subscriptions() : m.alert_no_available_channels()
              }
            />
          }
        >
          {(list) => (
            <ul className="divide-y">
              {list.map((sub, index) => (
                <li
                  key={sub.id}
                  className={cn(
                    "-mx-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 rounded-md px-3 py-3 animate-enter",
                    rowClickable,
                  )}
                  style={enterDelay(index)}
                  data-testid="alert-subscription"
                  {...rowActivationHandlers}
                >
                  <div className="flex min-w-0 flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      {channelIcon(sub.channelId)}
                      <button
                        type="button"
                        className={cn(
                          rowLinkButton,
                          "min-w-0 font-medium [overflow-wrap:anywhere]",
                        )}
                        onClick={() => dialog.show(sub)}
                        {...rowLink}
                      >
                        {sub.channelName}
                      </button>
                      {sub.enabled ? null : (
                        <StatusDot tone="idle">
                          <span className="text-xs text-muted-foreground">{m.rules_off()}</span>
                        </StatusDot>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1" data-testid="alert-subscription-sites">
                      {sub.allSites ? (
                        <Badge size="sm" tone="neutral">
                          {m.alert_all_sites()}
                        </Badge>
                      ) : (
                        <>
                          {sub.sites.slice(0, SITE_BADGES).map((site) => (
                            <Badge
                              size="sm"
                              key={site.id}
                              tone="neutral"
                              className="max-w-48 truncate"
                              title={site.name}
                            >
                              {site.name}
                            </Badge>
                          ))}
                          {sub.sites.length > SITE_BADGES ? (
                            <Badge
                              size="sm"
                              tone="neutral"
                              title={sub.sites
                                .slice(SITE_BADGES)
                                .map((site) => site.name)
                                .join(", ")}
                            >{`+${sub.sites.length - SITE_BADGES}`}</Badge>
                          ) : null}
                        </>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {sub.kinds.map((kind) => (
                        <Badge size="sm" key={kind} tone="neutral">
                          {alertLabel(kind)}
                        </Badge>
                      ))}
                    </div>
                  </div>
                  <div className="self-start">
                    <ItemMenu
                      testId="alert-subscription-actions"
                      remove={{
                        label: m.alert_unsubscribe(),
                        title: m.alert_unsubscribe(),
                        note: sub.channelName,
                        onConfirm: async () => {
                          await client.alerts.unsubscribe({ id: sub.id });
                          await queries.invalidateQueries({ queryKey: orpc.alerts.key() });
                        },
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </QueryView>
      </PanelContent>
      {dialog.value ? (
        <SubscriptionDialog
          key={dialog.key}
          channels={choices.map((c) => ({ value: c.id, label: c.name, icon: channelIcon(c.id) }))}
          initial={editing}
          open={dialog.open}
          onOpenChange={dialog.onOpenChange}
        />
      ) : null}
    </Panel>
  );
}

/** The thresholds; the card frames the loading and error states too. */
function PolicyCard() {
  return (
    <SettingsCard
      title={m.alert_policy_title()}
      query={orpc.alerts.policy.queryOptions()}
      className="animate-enter"
      style={{ animationDelay: "240ms" }}
      mutation={orpc.alerts.setPolicy.mutationOptions()}
      toDraft={(saved: AlertPolicy) => saved}
      toInput={(draft) => draft}
      check={(input) => (alertPolicy.safeParse(input).success ? null : m.alert_check_fields())}
      layout="grid"
      saveTestId="alert-policy-save"
    >
      {({ draft, set }) => (
        <>
          {(
            [
              ["nodeOfflineSeconds", m.alert_offline_seconds(), 45, 3600],
              ["certificateHours", m.alert_certificate_hours(), 1, 720],
              ["minimumRequests", m.alert_minimum_requests(), 1, 1000000],
              ["windowMinutes", m.alert_window_minutes(), 1, 60],
              ["clockSkewSeconds", m.alert_clock_skew_seconds(), 5, 3600],
            ] as const
          ).map(([key, label, min, max]) => (
            <NumberField
              key={key}
              id={`alert-${key}`}
              label={label}
              value={String(draft[key])}
              min={min}
              max={max}
              onChange={(value) => set({ [key]: Number(value) })}
            />
          ))}
          <NumberField
            id="alert-ratio"
            label={m.alert_error_ratio()}
            value={String(Math.round(draft.errorRatio * 100))}
            min={1}
            max={100}
            onChange={(value) => set({ errorRatio: Number(value) / 100 })}
          />
        </>
      )}
    </SettingsCard>
  );
}

function ChannelDialog({
  initial,
  open,
  onOpenChange,
}: { initial?: EditableChannel } & DialogProps) {
  const [kind, setKind] = React.useState<AlertChannelConfig["kind"]>(
      (initial?.kind as AlertChannelConfig["kind"]) ?? "webhook",
    ),
    [platform, setPlatform] = React.useState(initial?.platform ?? false),
    [locale, setLocale] = React.useState<string>(initial?.locale ?? "zh-CN");
  const [replaceConfig, setReplaceConfig] = React.useState(!initial);
  const meta = { invalidates: [orpc.alerts.key()] };
  const update = useMutation({ ...orpc.alerts.updateChannel.mutationOptions(), meta });
  const mutation = useMutation({ ...orpc.alerts.createChannel.mutationOptions(), meta });
  const [region, setRegion] = React.useState("ap-guangzhou");
  const fields = CONFIG_FIELDS[kind];
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={initial ? m.common_edit() : m.alert_channel_add()}
      submitLabel={initial ? m.common_save() : m.common_create()}
      submitTestId="alert-channel-submit"
      onSubmit={async (data) => {
        let config: AlertChannelConfig | undefined;
        if (replaceConfig) {
          const values: Record<string, unknown> = { kind };
          if (kind === "tencent_sms") values.region = region;
          for (const field of fields) {
            const value = String(data.get(field.name) ?? "").trim();
            if (field.type === "list") values[field.name] = splitList(value);
            else if (field.type === "number")
              values[field.name] = value ? Number(value) : undefined;
            else if (value) values[field.name] = value;
          }
          const parsed = alertChannelConfig.safeParse(values);
          if (!parsed.success) throw new Error(m.alert_check_fields());
          config = parsed.data;
        }
        const common = {
          name: String(data.get("channel-name")),
          platform,
          locale: locale as "zh-CN" | "en",
        };
        if (initial) await update.mutateAsync({ id: initial.id, ...common, config });
        else if (config) await mutation.mutateAsync({ ...common, config });
        onOpenChange(false);
      }}
    >
      <Field>
        <FieldLabel htmlFor="channel-name">{m.cert_name()}</FieldLabel>
        <Input
          id="channel-name"
          name="channel-name"
          required
          maxLength={100}
          defaultValue={initial?.name}
        />
      </Field>
      {initial ? (
        <SwitchField
          id="channel-replace-config"
          label={m.alert_rotate_credentials()}
          checked={replaceConfig}
          onCheckedChange={setReplaceConfig}
        />
      ) : null}
      <FormSelect
        id="channel-kind"
        popupClassName="max-h-[var(--available-height)]"
        disabled={!replaceConfig}
        label={m.alert_channel_kind()}
        value={kind}
        onChange={(value) => setKind(value as typeof kind)}
        options={CHANNEL_KINDS.map((kind) => ({
          value: kind,
          label: kindLabel(kind),
          icon: <ChannelIcon kind={kind} />,
        }))}
      />
      {replaceConfig && kind === "tencent_sms" ? (
        <FormSelect
          id="channel-region"
          label={m.alert_sms_region()}
          value={region}
          onChange={setRegion}
          options={[
            { value: "ap-guangzhou", label: m.alert_sms_region_guangzhou() },
            { value: "ap-beijing", label: m.alert_sms_region_beijing() },
            { value: "ap-nanjing", label: m.alert_sms_region_nanjing() },
          ]}
        />
      ) : null}
      {replaceConfig &&
        fields.map((field) => (
          <Field key={`${kind}-${field.name}`}>
            <FieldLabel htmlFor={`channel-${field.name}`}>{field.label()}</FieldLabel>
            <Input
              id={`channel-${field.name}`}
              name={field.name}
              required={!field.optional}
              type={
                field.type === "secret" ? "password" : field.type === "number" ? "number" : "text"
              }
              defaultValue={field.initial}
              min={field.type === "number" ? 1 : undefined}
              autoComplete="off"
            />
          </Field>
        ))}
      <FormSelect
        id="channel-locale"
        label={m.alert_language()}
        value={locale}
        onChange={setLocale}
        options={[
          { value: "zh-CN", label: m.language_zh_cn() },
          { value: "en", label: m.language_en() },
        ]}
      />
      <SwitchField
        id="channel-platform"
        label={m.alert_platform_scope()}
        checked={platform}
        onCheckedChange={setPlatform}
      />
    </FormDialog>
  );
}
function SubscriptionDialog({
  channels,
  initial,
  open,
  onOpenChange,
}: {
  channels: Option[];
  initial?: Subscription;
} & DialogProps) {
  const [channelId, setChannelId] = React.useState(channels[0]?.value ?? ""),
    [allSites, setAllSites] = React.useState(initial?.allSites ?? false),
    [sites, setSites] = React.useState<ReadonlyMap<string, string>>(
      () => new Map(initial?.sites.map((site) => [site.id, site.name])),
    ),
    [kinds, setKinds] = React.useState<AlertKind[]>(initial?.kinds ?? [...alertKind.options]),
    [enabled, setEnabled] = React.useState(initial?.enabled ?? true);
  const meta = { invalidates: [orpc.alerts.key()] };
  const subscribe = useMutation({ ...orpc.alerts.subscribe.mutationOptions(), meta }),
    update = useMutation({ ...orpc.alerts.updateSubscription.mutationOptions(), meta });
  return (
    <FormDialog
      open={open}
      title={initial ? m.common_edit() : m.alert_subscribe()}
      submitLabel={m.common_save()}
      submitTestId="alert-subscription-submit"
      onOpenChange={onOpenChange}
      onSubmit={async () => {
        if (!channelId || !kinds.length || (!allSites && !sites.size))
          throw new Error(m.alert_check_fields());
        const fields = { kinds, allSites, siteIds: allSites ? [] : [...sites.keys()], enabled };
        if (initial) await update.mutateAsync({ id: initial.id, ...fields });
        else await subscribe.mutateAsync({ channelId, ...fields });
        onOpenChange(false);
      }}
    >
      <FormSelect
        id="alert-channel"
        label={m.alert_channel_label()}
        value={channelId}
        options={channels}
        onChange={setChannelId}
        disabled={!!initial}
      />
      <SwitchField
        id="subscribe-all-sites"
        label={m.alert_all_sites()}
        checked={allSites}
        onCheckedChange={setAllSites}
      />
      {allSites ? null : (
        <SiteMultiSelect
          id="alert-sites"
          label={m.nav_sites()}
          searchLabel={m.alert_site_search()}
          selected={sites}
          onChange={setSites}
        />
      )}
      {alertKind.options.map((kind) => (
        <SwitchField
          key={kind}
          id={`subscribe-${kind}`}
          label={alertLabel(kind)}
          checked={kinds.includes(kind)}
          onCheckedChange={(checked) =>
            setKinds(checked ? [...kinds, kind] : kinds.filter((k) => k !== kind))
          }
        />
      ))}
      <SwitchField
        id="subscribe-enabled"
        label={m.alert_enable()}
        checked={enabled}
        onCheckedChange={setEnabled}
      />
    </FormDialog>
  );
}
