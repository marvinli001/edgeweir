import { type BatchInput, type BatchPreview, siteCertificateIds } from "@edgeweir/contract";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/arc/button/button";
import { Checkbox } from "@/components/arc/checkbox/checkbox";
import { Input } from "@/components/arc/input/input";
import { Textarea } from "@/components/arc/textarea/textarea";
import { FormSelect } from "@/components/form-select";
import { Field, FieldError, FieldLabel } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { Spinner } from "@/components/layout/spinner";
import { SafetyNote } from "@/components/safety-note";
import { SwitchField } from "@/components/site/fields";
import { certificateErrorText } from "@/lib/certificate-errors";
import { certificateImport } from "@/lib/certificate-import";
import { formatDateTime, m } from "@/lib/i18n";
import { client, errorMessage, orpc } from "@/lib/orpc";
import { randomUuid } from "@/lib/uuid";

const label = (code: string) =>
  (m as unknown as Record<string, () => string>)[`cb_${code.toLowerCase()}`]?.() ??
  certificateErrorText(code);
export function CertificateBatches() {
  const [multi, setMulti] = useState(false);
  const [submitted, setSubmitted] = useState<Record<string, string>>({});
  const [fileTooLarge, setFileTooLarge] = useState(false);
  const [text, setText] = useState(""),
    [email, setEmail] = useState(""),
    [siteId, setSite] = useState(""),
    [accountId, setAccount] = useState(""),
    [credential, setCredential] = useState("");
  const [grouping, setGroup] = useState<BatchInput["grouping"]>("perDomain"),
    [bind, setBind] = useState(false),
    [keyType, setKeyType] = useState<BatchInput["keyType"]>("ec256");
  const [replaceIds, setReplace] = useState<string[]>([]);
  const [batch, setBatch] = useState(""),
    [offset, page] = useState(0);
  const sites = useQuery(orpc.sites.list.queryOptions({ input: { page: 1, pageSize: 100 } }));
  const accounts = useQuery(orpc.acmeAccounts.list.queryOptions());
  const credentials = useQuery(orpc.dnsCredentials.list.queryOptions());
  const https = useQuery({
    ...orpc.https.get.queryOptions({ input: { id: siteId } }),
    enabled: !!siteId && !multi,
  });
  const certs = useQuery(orpc.certificates.list.queryOptions());
  const history = useQuery(orpc.certificateBatches.list.queryOptions({ input: {} }));
  const detail = useQuery({
    ...orpc.certificateBatches.get.queryOptions({ input: { id: batch, offset } }),
    enabled: !!batch,
    refetchInterval: 5000,
    meta: { background: true },
  });
  const account = accounts.data?.find((a) => a.id === accountId);
  const parsed = certificateImport(text, siteId, multi, grouping === "manual");
  const contact = account?.email ?? email;
  const requests: BatchInput[] = [...parsed.sites].map(([target, items]) => ({
    items,
    siteId: target,
    grouping,
    bind,
    supervised: false,
    replaceIds: bind && !multi ? replaceIds : [],
    email: contact,
    accountId: account?.id,
    ca: account?.ca ?? undefined,
    keyType,
    challenge: credential ? "dns01" : "http01",
    dnsCredentialId: credential || undefined,
  }));
  const preview = useMutation({
    mutationFn: async (inputs: BatchInput[]) => {
      const plans: { input: BatchInput; result: BatchPreview; key: string }[] = [];
      for (const input of inputs) {
        plans.push({
          input,
          result: await client.certificateBatches.preview(input),
          key: randomUuid(),
        });
      }
      return { inputs, plans };
    },
  });
  const current =
    JSON.stringify(requests) === JSON.stringify(preview.data?.inputs) ? preview.data : undefined;
  const siteName = (id: string) => sites.data?.items.find((s) => s.id === id)?.name ?? id;
  const open = (id: string) => {
    setBatch(id);
    page(0);
  };
  const action = useMutation({
    mutationFn: async (work: () => Promise<unknown>) => {
      await work();
      await history.refetch();
      if (batch) await detail.refetch();
    },
  });
  const busy = action.isPending || preview.isPending;
  const error = action.error ?? preview.error ?? detail.error ?? history.error ?? sites.error;
  const tooLarge = fileTooLarge || parsed.count > 500 || new Blob([text]).size > 131072;
  return (
    <Panel>
      <PanelHeader>
        <PanelTitle>{m.cb_title()}</PanelTitle>
      </PanelHeader>
      <PanelContent form="stacked">
        <SwitchField
          id="cb-multi"
          label={m.cb_multi()}
          checked={multi}
          onCheckedChange={setMulti}
        />
        {!multi && (
          <FormSelect
            id="cb-site"
            label={m.cb_site()}
            value={siteId || null}
            options={(sites.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))}
            onChange={(v) => {
              setSite(v);
              setReplace([]);
            }}
          />
        )}
        <FormSelect
          id="cb-account"
          label={m.cb_account_label()}
          value={accountId}
          options={[
            { value: "", label: m.cb_default() },
            ...(accounts.data ?? [])
              .filter((a) => a.ca)
              .map((a) => ({ value: a.id, label: [a.ca, a.email].join(" · ") })),
          ]}
          onChange={setAccount}
        />
        {!account && (
          <Field>
            <FieldLabel htmlFor="cb-email">{m.cert_email()}</FieldLabel>
            <Input
              id="cb-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
        )}
        <FormSelect
          id="cb-key"
          label={m.cert_key_type()}
          value={keyType}
          onChange={setKeyType}
          options={[
            { value: "ec256", label: m.cert_key_ec256() },
            { value: "rsa2048", label: m.cert_key_rsa2048() },
          ]}
        />
        <FormSelect
          id="cb-method"
          label={m.cert_challenge()}
          value={credential}
          onChange={setCredential}
          options={[
            { value: "", label: m.cert_http01() },
            ...(credentials.data ?? []).map((d) => ({
              value: d.id,
              label: [m.cert_dns01(), d.zone, d.name].join(" · "),
            })),
          ]}
        />
        <FormSelect
          id="cb-mode"
          label={m.cb_mode()}
          value={grouping}
          onChange={setGroup}
          options={[
            { value: "perDomain", label: m.cb_single() },
            { value: "siteSan", label: m.cb_san() },
            { value: "manual", label: m.cb_manual() },
          ]}
        />
        {grouping !== "perDomain" && <SafetyNote>{m.cb_disclose()}</SafetyNote>}
        <Field>
          <FieldLabel htmlFor="cb-text">{multi ? m.cb_csv_sites() : m.cb_names()}</FieldLabel>
          <Textarea
            id="cb-text"
            rows={4}
            value={text}
            onChange={(e) => {
              setFileTooLarge(false);
              setText(e.target.value);
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="cb-file">{m.cb_file()}</FieldLabel>
          <Input
            id="cb-file"
            type="file"
            accept=".csv,.txt"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              setFileTooLarge(f.size > 131072);
              if (f.size <= 131072) setText(await f.text());
            }}
          />
          {!!parsed.invalidSite && (
            <FieldError>{m.cb_site_error({ line: parsed.invalidSite })}</FieldError>
          )}
          {tooLarge && <FieldError>{m.cb_limit()}</FieldError>}
        </Field>
        <SwitchField id="cb-bind" label={m.cb_bind()} checked={bind} onCheckedChange={setBind} />
        {bind &&
          !multi &&
          https.data &&
          siteCertificateIds(https.data).map((id) => (
            <label htmlFor={id} className="flex items-center gap-2" key={id}>
              <Checkbox
                id={id}
                checked={replaceIds.includes(id)}
                onCheckedChange={(yes) =>
                  setReplace(yes ? [...replaceIds, id] : replaceIds.filter((x) => x !== id))
                }
              />
              {m.cb_replace()} · {certs.data?.find((c) => c.id === id)?.name}
            </label>
          ))}
        <Button
          className="self-start"
          disabled={
            busy ||
            (!multi && !siteId) ||
            !contact ||
            !parsed.count ||
            !!parsed.invalidSite ||
            tooLarge
          }
          onClick={() => {
            setSubmitted({});
            preview.mutate(requests);
          }}
        >
          {preview.isPending && <Spinner />}
          {m.cb_preview()}
        </Button>
        {current && !tooLarge && (
          <>
            {current.plans.map(({ input, result, key }) => (
              <div key={key} className="min-w-0 wrap-anywhere">
                <strong>
                  {siteName(input.siteId)} ·{" "}
                  {m.cb_summary({ orders: result.newOrders, slots: result.slots })}
                </strong>
                {submitted[key] && (
                  <Button size="sm" onClick={() => open(submitted[key] as string)}>
                    {m.cb_history()}
                  </Button>
                )}
                {!result.caaChecked && <SafetyNote>{m.cb_caa_unchecked()}</SafetyNote>}
                <ul className="max-h-80 overflow-auto text-sm">
                  {result.groups.map((g) => (
                    <li key={g.lines.join()} className="py-2 wrap-anywhere">
                      {g.lines.join(", ")} · {g.names.join(", ")} ·{" "}
                      {g.reasons.map(label).join(", ") || label(g.action)}{" "}
                      {g.retryAt && formatDateTime(g.retryAt)}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            <Button
              disabled={
                busy ||
                current.plans.every((p) => submitted[p.key]) ||
                current.plans.some((p) =>
                  p.result.groups.some(
                    (g) => g.action === "blocked" && !g.reasons.includes("duplicate"),
                  ),
                )
              }
              onClick={() =>
                action.mutate(async () => {
                  for (const plan of current.plans) {
                    if (submitted[plan.key]) continue;
                    const row = await client.certificateBatches.create({
                      ...plan.input,
                      revision: plan.result.revision,
                      idempotencyKey: plan.key,
                    });
                    setSubmitted((previous) => ({ ...previous, [plan.key]: row.id }));
                    open(row.id);
                  }
                  if (!multi) preview.reset();
                })
              }
            >
              {action.isPending && <Spinner />}
              {m.cb_create()}
            </Button>
          </>
        )}
        <FormSelect
          id="cb-history"
          label={m.cb_history()}
          value={batch || null}
          onChange={open}
          options={(history.data ?? []).map((r) => ({
            value: r.id,
            label: [siteName(r.siteId), formatDateTime(r.createdAt), r.total].join(" · "),
          }))}
        />
        {detail.isLoading && <Spinner />}
        {detail.data && (
          <>
            <ul className="divide-y">
              {detail.data.items.map((row) => (
                <li key={row.id} className="py-2 wrap-anywhere">
                  {row.names.join(", ")} · {label(row.status)} {row.error && label(row.error)}{" "}
                  {row.retryAt && formatDateTime(row.retryAt)}{" "}
                  {row.revision && `${row.confirmed}/${row.targets}`}
                  {["failed", "bindingFailed"].includes(row.status) && (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        action.mutate(() =>
                          client.certificateBatches.retry({ id: batch, itemIds: [row.id] }),
                        )
                      }
                    >
                      {m.common_retry()}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              {offset > 0 && <Button onClick={() => page(offset - 50)}>{m.cb_previous()}</Button>}
              {offset + 50 < detail.data.total && (
                <Button onClick={() => page(offset + 50)}>{m.cb_next()}</Button>
              )}
              <Button
                disabled={busy}
                onClick={() => action.mutate(() => client.certificateBatches.cancel({ id: batch }))}
              >
                {m.cb_stop()}
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  action.mutate(async () => {
                    const { csv } = await client.certificateBatches.export({ id: batch });
                    const a = document.createElement("a");
                    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
                    a.download = `${batch}.csv`;
                    a.click();
                    URL.revokeObjectURL(a.href);
                  })
                }
              >
                {m.cb_export()}
              </Button>
            </div>
          </>
        )}
        {error && <FieldError>{errorMessage(error)}</FieldError>}
      </PanelContent>
    </Panel>
  );
}
