import { type DefenseSettings, type DefenseState, defenseSettings } from "@edgeweir/contract";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { FormDialog } from "@/components/form-dialog";
import { FormSelect } from "@/components/form-select";
import { Field, FieldLabel } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { Spinner } from "@/components/layout/spinner";
import { NumberField, SwitchField } from "@/components/site/fields";
import { QueryView } from "@/components/states";
import { formatDateMinutes, m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";

const actions = { observe: m.defense_observe, challenge: m.defense_challenge, ban: m.defense_ban };
const reasons: Record<string, () => string> = {
  below: m.defense_below,
  threshold: m.defense_hit,
  contributors: m.defense_few,
  consecutive: m.defense_wait,
  overflow: m.defense_overflow,
  clock: m.defense_clock,
  revision: m.defense_revision,
  restart: m.defense_restart,
  protected: m.defense_protected,
  capacity: m.defense_capacity,
};
const dimensions = {
  ip: m.defense_ip,
  path: m.defense_path,
  asn: m.defense_asn,
  subnet: m.defense_subnet,
  ja4: m.defense_ja4,
};
const meta = { invalidates: [orpc.defense.key(), orpc.bans.key()] };

export function DefenseCard({ id }: { id: string }) {
  const query = useQuery(
    orpc.defense.get.queryOptions({
      input: { id },
      refetchInterval: 5000,
      meta: { background: true },
    }),
  );
  const pause = useMutation({ ...orpc.defense.pause.mutationOptions(), meta });
  const revoke = useMutation({ ...orpc.defense.revoke.mutationOptions(), meta });
  const [editing, setEditing] = useState<DefenseState>();
  const now = Math.floor(Date.now() / 1000);
  return (
    <Panel className="animate-enter">
      <PanelHeader>
        <PanelTitle>{m.defense_title()}</PanelTitle>
      </PanelHeader>
      <QueryView query={query} frame={PanelContent}>
        {(data) => (
          <PanelContent className="grid gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {data.settings ? (
                <span>
                  {dimensions[data.settings.dimension]()} · {actions[data.settings.action]()} ·{" "}
                  {data.settings.threshold} / {data.settings.windowSeconds}s
                </span>
              ) : (
                m.defense_empty()
              )}
              {!data.supported && m.defense_unsupported()}
              <Button size="sm" onClick={() => setEditing(data)}>
                {m.common_edit()}
              </Button>
              {data.revision && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pause.isPending}
                  onClick={() =>
                    data.revision &&
                    pause.mutate({ id, paused: !data.paused, expectedRevision: data.revision })
                  }
                >
                  {pause.isPending && <Spinner />}
                  {data.paused ? m.defense_resume() : m.defense_pause()}
                </Button>
              )}
            </div>
            {data.events.length === 0 && m.defense_no_events()}
            {data.events.map((e) => (
              <div key={e.id} className="grid min-w-0 gap-1 border-t pt-3 text-sm">
                <div className="break-all">
                  {formatDateMinutes(new Date(e.end * 1000).toISOString())} · {e.value} · {e.count}{" "}
                  / {e.threshold} · {actions[e.decision]()} ·{" "}
                  {(reasons[e.reason] ?? m.defense_incomplete)()}
                </div>
                <div className="break-all text-muted-foreground">
                  {e.revision.slice(0, 8)} ·{" "}
                  {m.defense_evidence({
                    received: e.receivedNodes,
                    expected: e.expectedNodes,
                    applied: e.appliedNodes,
                    counts: e.contributions.join(" + "),
                    missing: e.missing,
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {e.revoked && m.defense_revoked()}
                  {!e.revoked && e.expires > now ? (
                    <>
                      <span>{m.defense_left({ seconds: e.expires - now })}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={revoke.isPending}
                        onClick={() => revoke.mutate({ id, eventId: e.id, owner: e.owner })}
                      >
                        {revoke.isPending && <Spinner />}
                        {m.defense_revoke()}
                      </Button>
                    </>
                  ) : e.cooldown > now ? (
                    m.defense_cooling({ seconds: e.cooldown - now })
                  ) : (
                    e.expires > 0 && m.defense_expired()
                  )}
                </div>
              </div>
            ))}
          </PanelContent>
        )}
      </QueryView>
      {editing && <DefenseForm id={id} data={editing} close={() => setEditing(undefined)} />}
    </Panel>
  );
}

function DefenseForm({ id, data, close }: { id: string; data: DefenseState; close: () => void }) {
  const save = useMutation({ ...orpc.defense.update.mutationOptions(), meta });
  const [s, set] = useState<DefenseSettings>(
    () =>
      data.settings ??
      defenseSettings.parse({ dimension: "path", windowSeconds: 10, threshold: 100 }),
  );
  const numbers = [
    ["threshold", m.defense_threshold(), 1, 1000000000],
    ["minNodes", m.defense_min_nodes(), 2, 1000],
    ["coverage", m.defense_coverage(), 50, 100],
    ["consecutive", m.defense_consecutive(), 1, 6],
    ["ttlSeconds", m.defense_ttl(), 60, 1800],
    ["cooldownSeconds", m.defense_cooldown(), 10, 3600],
  ] as const;
  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={m.defense_title()}
      submitLabel={m.common_save()}
      submitDisabled={
        !defenseSettings.safeParse(s).success || (!data.supported && s.action !== "observe")
      }
      onSubmit={async () => {
        await save.mutateAsync({ id, expectedRevision: data.revision, settings: s });
        close();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <FormSelect
          id="defense-dimension"
          label={m.defense_dimension()}
          value={s.dimension}
          options={Object.entries(dimensions).map(([value, label]) => ({ value, label: label() }))}
          onChange={(dimension) =>
            set({ ...s, dimension: dimension as DefenseSettings["dimension"], action: "observe" })
          }
        />
        <FormSelect
          id="defense-action"
          label={m.defense_action()}
          value={s.action}
          options={Object.entries(actions)
            .filter(([k]) => k !== "ban" || s.dimension === "ip")
            .map(([value, label]) => ({ value, label: label() }))}
          onChange={(action) => set({ ...s, action: action as DefenseSettings["action"] })}
        />
        <FormSelect
          id="defense-window"
          label={m.defense_window()}
          value={String(s.windowSeconds)}
          options={["10", "30", "60"].map((value) => ({ value, label: value }))}
          onChange={(value) =>
            set({ ...s, windowSeconds: Number(value) as DefenseSettings["windowSeconds"] })
          }
        />
        <SwitchField
          id="defense-prefix"
          label={m.defense_prefix()}
          checked={s.prefix}
          onCheckedChange={(prefix) => set({ ...s, prefix })}
        />
        {(["host", "path"] as const).map((k) => (
          <Field key={k}>
            <FieldLabel htmlFor={k}>
              {k === "host" ? m.defense_host() : m.defense_path()}
            </FieldLabel>
            <Input id={k} value={s[k]} onChange={(e) => set({ ...s, [k]: e.target.value })} />
          </Field>
        ))}
        {numbers.map(([k, label, min, max]) => (
          <NumberField
            key={k}
            id={k}
            label={label}
            min={min}
            max={max}
            value={String(s[k] || "")}
            onChange={(v) => set({ ...s, [k]: Number(v) })}
          />
        ))}
      </div>
    </FormDialog>
  );
}
