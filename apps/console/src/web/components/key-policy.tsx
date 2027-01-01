import {
  type AccessKey,
  cidrsOverlap,
  loginAllowListContains,
  type NetworkPolicy,
  networkPolicy,
  parseCidr,
} from "@edgeweir/contract";
import { Cancel01Icon, Copy01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import { Textarea } from "@/components/arc/textarea/textarea";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Field, FieldError, FieldLabel } from "@/components/layout/form";
import { SafetyNote } from "@/components/safety-note";
import { SwitchField } from "@/components/site/fields";
import { QueryView } from "@/components/states";
import { m, timeAgo } from "@/lib/i18n";
import { splitList } from "@/lib/lists";
import { orpc } from "@/lib/orpc";

type Summary = Pick<AccessKey, "networkCount" | "networkMode" | "policyRevision" | "lastDeniedAt">;

export function KeyPolicySummary({ item }: { item: Summary }) {
  return (
    <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
      {item.networkMode === "allow"
        ? m.key_policy_count({ count: item.networkCount, revision: item.policyRevision })
        : m.key_policy_any({ revision: item.policyRevision })}
      {item.lastDeniedAt ? (
        <span>{m.key_policy_denied({ time: timeAgo(item.lastDeniedAt) })}</span>
      ) : null}
    </span>
  );
}

export function CopyKey({
  item,
  onCopy,
}: {
  item: Summary & { prefix: string; networkPolicy?: NetworkPolicy };
  onCopy: () => Promise<unknown>;
}) {
  const [open, setOpen] = React.useState(false);
  const limited = item.networkMode === "allow";
  const source = useQuery({ ...orpc.accessKeys.source.queryOptions(), enabled: open && limited });
  return (
    <ConfirmDialog
      onOpenChange={setOpen}
      confirmDisabled={limited && !source.data}
      title={m.key_policy_copy()}
      note={`${item.prefix}…`}
      confirmLabel={m.key_policy_duplicate()}
      onConfirm={onCopy}
      trigger={
        <Button className="icon-button" size="sm" variant="ghost" aria-label={m.key_policy_copy()}>
          <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} />
        </Button>
      }
    >
      <KeyPolicySummary item={item} />
      {limited ? (
        <QueryView query={source}>
          {({ currentIp }) => (
            <>
              <SourceAddress ip={currentIp} />
              <SafetyNote>
                {loginAllowListContains(item.networkPolicy?.cidrs ?? [], currentIp)
                  ? m.key_policy_match()
                  : m.key_policy_confirm()}
              </SafetyNote>
            </>
          )}
        </QueryView>
      ) : null}
    </ConfirmDialog>
  );
}

function SourceAddress({ ip }: { ip: string }) {
  return (
    <span className="break-all text-sm" aria-live="polite">
      {ip ? m.key_policy_source({ ip }) : m.key_policy_unknown()}
    </span>
  );
}

export function useKeyPolicy(initial?: NetworkPolicy) {
  const id = React.useId();
  const [limited, setLimited] = React.useState(initial?.mode === "allow");
  const [text, setText] = React.useState(initial?.cidrs.join("\n") ?? "");
  const [confirmed, setConfirmed] = React.useState("");
  const source = useQuery({ ...orpc.accessKeys.source.queryOptions(), enabled: limited });
  const currentIp = source.data?.currentIp ?? "";
  const parsed = networkPolicy.safeParse(
    limited ? { mode: "allow", cidrs: splitList(text) } : { mode: "unrestricted", cidrs: [] },
  );
  const cidrs = parsed.data?.cidrs ?? [];
  const ranges = cidrs.map(parseCidr);
  const overlap = ranges.some(
    (a, i) => a && ranges.slice(i + 1).some((b) => b && cidrsOverlap(a, b)),
  );
  const matches = loginAllowListContains(cidrs, currentIp);
  const warning = limited
    ? parsed.success && source.data && !matches
      ? m.key_policy_confirm()
      : ""
    : initial?.mode === "allow"
      ? m.key_policy_clear()
      : "";
  const confirmation = JSON.stringify([limited, currentIp, cidrs]);
  const valid =
    parsed.success && (!limited || !!source.data) && (!warning || confirmed === confirmation);
  function change(value: string) {
    setText(value);
    setConfirmed("");
  }
  return {
    valid,
    value: parsed.data,
    field: (
      <div className="flex w-full min-w-0 flex-col gap-2">
        <SwitchField
          id={id}
          label={m.key_policy_restrict()}
          checked={limited}
          testId="key-policy-switch"
          onCheckedChange={(v) => {
            setLimited(v);
            setConfirmed("");
          }}
          className="self-start"
        />
        {limited ? (
          <div className="flex min-w-0 flex-col gap-2 animate-enter">
            <Field>
              <FieldLabel htmlFor={`${id}-list`}>{m.key_policy_cidrs()}</FieldLabel>
              <Textarea
                id={`${id}-list`}
                data-testid="key-policy-input"
                rows={3}
                className="max-h-44 font-mono text-sm"
                spellCheck={false}
                value={text}
                placeholder={m.key_policy_placeholder()}
                onChange={(e) => change(e.target.value)}
                aria-invalid={!parsed.success}
              />
              {!parsed.success ? <FieldError>{m.key_policy_invalid()}</FieldError> : null}
            </Field>
            <div
              className="flex max-h-36 flex-wrap gap-1 overflow-y-auto"
              data-testid="key-policy-preview"
            >
              {cidrs.map((cidr) => (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="min-w-0 max-w-full font-mono"
                  key={cidr}
                  aria-label={m.key_policy_remove({ cidr })}
                  onClick={() => change(cidrs.filter((c) => c !== cidr).join("\n"))}
                >
                  <span className="truncate">{cidr}</span>
                  <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
                </Button>
              ))}
            </div>
            {overlap ? <SafetyNote>{m.key_policy_overlap()}</SafetyNote> : null}
            <SafetyNote>{m.key_policy_egress()}</SafetyNote>
            <QueryView query={source}>
              {({ currentIp }) => <SourceAddress ip={currentIp} />}
            </QueryView>
            {matches ? (
              <span className="text-sm text-success-ink">{m.key_policy_match()}</span>
            ) : null}
          </div>
        ) : null}
        {warning ? (
          <SwitchField
            id={`${id}-confirm`}
            testId="key-policy-confirm"
            label={warning}
            checked={confirmed === confirmation}
            onCheckedChange={(v) => setConfirmed(v ? confirmation : "")}
            className="self-start text-warning-ink"
          />
        ) : null}
      </div>
    ),
  };
}
