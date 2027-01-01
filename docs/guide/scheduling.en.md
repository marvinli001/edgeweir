# Regional probes and scheduling

Regional probes, node metrics, scheduling addresses with backup IP levels, and scheduling rules that change DNS by metrics.

![Monitoring with no probes and probe settings](../assets/ui/monitoring.en.png)

## Concepts

| Term | Definition |
| --- | --- |
| Region | A geographic label for node groups and probes (for example East China), see [Regions](clusters.en.md#regions). |
| Regional probe | A process running `edgeweir-node probe` in a region that probes every node's scheduling addresses from there. It runs no OpenResty and listens on no port. |
| Prober | A regional probe, or a node with **Also probes** on. |
| Scheduling address | A node address DNS and probes use, with a level: primary 0 and up to ten backup levels. |
| Node metrics | CPU, load, memory, egress bandwidth, and active connections from the node's heartbeat. |
| Scheduling rule | A rule that acts on a cluster's DNS records by node metrics or probe results. |

## How it works

1. Each round, a prober gets its targets from the console (every scheduling address of every enabled node × every listener port of its cluster), probes them, and reports the results.
2. Every 10 seconds the console decides whether each address is reachable and evaluates every rule for every node; a probe report triggers another evaluation right away.
3. When a node moves to a backup address, or a rule's action takes effect or recovers, the console publishes the cluster's DNS revision and writes it to the provider.

Only clusters whose DNS mode is **Automatic** are affected, see [DNS steering and alerts](dns.en.md#configure-dns-steering).

## Regional probes

### Add a probe

Prerequisites: a region exists (**Clusters & nodes** → **Regions** → **New region**); the probe host can reach the node channel URL ("Node channel" in **System settings**, 8443 by default) and the nodes' listener ports. No inbound port is needed.

1. Open **System settings**, switch to the **Monitoring** tab (`/system?tab=probes`), and click **Add probe**.
2. Fill in **Probe name** (at most 64 characters) and select **Region** and **Valid for** (15 minutes, 1 hour, or 24 hours; 1 hour by default).
3. Click **Generate token**. The dialog shows the **Start command**, the time left, the **Enrollment token**, the **Node channel**, and the **CA fingerprint**, once.
4. Run the **Start command** on the probe host:

   ```bash title="Probe host"
   export EDGEWEIR_TOKEN='<enrollment token>'
   docker run -d --name edgeweir-probe --restart unless-stopped --no-healthcheck -e EDGEWEIR_TOKEN \
     -e EDGEWEIR_SERVER=https://cdn-admin.example.com:8443 -e EDGEWEIR_CA_SHA256=<CA fingerprint> \
     -e EDGEWEIR_STATE_DIR=/var/lib/edgeweir-probe -v edgeweir-probe:/var/lib/edgeweir-probe \
     --entrypoint /usr/local/bin/edgeweir-node ghcr.io/marvinli001/edgeweir-node:latest probe
   ```

   Without containers, run the systemd unit `edgeweir-probe.service` on a host with edgeweir-node installed:

   ```bash title="Probe host"
   sudo tee /etc/default/edgeweir-probe >/dev/null <<'CONF'
   EDGEWEIR_SERVER=https://cdn-admin.example.com:8443
   EDGEWEIR_CA_SHA256=<CA fingerprint>
   EDGEWEIR_TOKEN=<enrollment token>
   CONF
   sudo chmod 600 /etc/default/edgeweir-probe
   sudo systemctl enable --now edgeweir-probe
   ```

5. Verify: the probe appears in the list on the **Monitoring** tab as **Online**, and **Last round** shows loss and RTT.

Compose, binary flags, the state directory, and re-enrollment: [Adding nodes](../deploy/nodes.en.md#regional-probes).

| Item | Behavior |
| --- | --- |
| Enrollment token | `ewp_` prefix, single-use; the database keeps only its SHA-256 and prefix. Creating one is audited as `probe.token_create` |
| Validity | The UI offers 15 minutes, 1 hour, or 24 hours; the API accepts 5 minutes to 7 days, 60 minutes by default |
| Node channel | The node channel URL in **System settings**, the same as for nodes |
| CA fingerprint | SHA-256 of the node channel's internal CA; the probe checks it before sending the token |
| Enrollment | The probe enrolls with the token on its first start and appears in the list from then on; audited as `probe.enroll` with the actor **Probe**. Later starts ignore the token |
| No region | The dialog shows **Create a region first** |

### Probe methods

| Listener | One attempt | Success |
| --- | --- | --- |
| HTTP | Connect, then `GET /.edgeweir/health` with `Host: health.edgeweir.invalid` | Status 200 |
| HTTPS | TLS (SNI `health.edgeweir.invalid`, certificate not verified), then as HTTP | Status 200 |
| Every listener, while an active node of the cluster lacks `probe-health-v1` | Open a TCP connection and close it | Connection established |

| Item | Behavior |
| --- | --- |
| Targets | Every scheduling address (all levels) of every enabled node × every listener port in the cluster's latest revision; a node that also probes skips itself |
| PROXY protocol | Listeners that require PROXY protocol get a PROXY v1 header first |
| Attempts | Each target gets **Attempts per round** attempts in a row per round, each bounded by **Timeout per attempt**; one probe probes at most 32 targets at a time |
| Results | Attempts sent, attempts lost, the median RTT of successful attempts (ms), and the error code of the last failure |
| Rounds | The next round starts one **Interval** after the current one started, or right away when the current one takes longer |

Health endpoint: on every edge listener, a node answers `GET /.edgeweir/health` for any Host with `200 ok` before any site lookup; it is not cached, not counted in statistics or access logs, and not affected by bans or rules. HTTPS listeners answer handshakes with SNI `health.edgeweir.invalid`, or without SNI, with a self-signed certificate the node generates (kept in the state directory, valid for 10 years, replaced 30 days before expiry, loaded at startup); such connections reach the health endpoint only, and other requests get 421. Nodes report the capability `probe-health-v1`.

### Probe settings

The **Probe settings** card on the **Monitoring** tab applies to every prober; probers pick up new values with their next round. Changes are audited as `system.probes_update`.

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| Interval (seconds) | 5–60 | 10 | Time between two rounds |
| Timeout per attempt (ms) | 500–10000, not longer than the interval | 3000 | Longest time one attempt may take |
| Attempts per round | 1–10 | 3 | Attempts per target and round |
| Failure loss threshold (%) | 1–100 | 50 | A prober whose loss on an address reaches this value counts the address as failing |
| Down after (seconds) | 5–3600 | 30 | How long an address fails before it counts as unreachable |
| Up after (seconds) | 5–3600 | 60 | How long an unreachable address answers before it counts as reachable again |

### Probe list

| Column | Content |
| --- | --- |
| Probe | Name and host name |
| Region | Region name and code |
| Status | **Online**: asked for targets or reported within 3 intervals (at least 30 seconds); **Offline**; **Disabled**; **Not enrolled** before enrollment completes |
| Last seen | When it last asked for targets or reported |
| Version | The probe's agent version; a probe not on the current node channel URL yet is also marked **Not switched**, **Cannot switch**, **On fallback**, or **Upgrade to switch**, see [Changing the node channel URL](../deploy/networking.en.md#changing-the-node-channel-url) |
| Last round | Loss, mean RTT of the answering targets, and targets that lost every attempt (**N targets unreachable**) |
| Targets | The probe's current target count |

| Action | Description |
| --- | --- |
| Probe results | The probe's latest result for every node address and port; clicking the probe's row opens it too |
| Rename | At most 64 characters; audited as `probe.update` |
| Disable / Enable | Disabling deletes its results, which no longer count; the node channel refuses it, except for certificate renewal and the node channel check; audited as `probe.update` |
| Delete | After confirming **Delete probe {name}? Its certificate is revoked**, revokes its certificate and deletes its results, audited as `probe.delete`; joining again needs a new token |

The **Last round** card below the list is a matrix of the latest results of every prober (probes, and nodes that also probe, marked **Node**) against every node: each cell is the median RTT (ms) of the node's answering addresses and ports, shaded by band (< 30, 30–80, 80–150, 150–250, ≥ 250 ms); a yellow dot in the corner marks loss; red cells lost every attempt and show the loss; **—** means no result (such as the node itself). The console keeps only the latest result per target, so the matrix shows the last round, not a history; it is hidden until there are results.

Probe result columns: **Prober** (in node details) or **Node** (in a probe's results), **Address** (address:port and method), **Loss**, **RTT**, **Error**, **Checked**. Error codes:

| Error | Code | Meaning |
| --- | --- | --- |
| Timed out | `timeout` | The attempt exceeded the timeout |
| Connection refused | `refused` | The port refused the connection |
| Connection reset | `reset` | The peer reset, aborted or closed the connection early (EOF included) |
| TLS handshake failed | `tls` | The handshake with an HTTPS listener failed |
| Unexpected status | `status` | The health endpoint did not answer 200, or the reply is not HTTP |
| Unreachable | `unreachable` | Any other connection error (such as an unreachable network) |

Only the latest result per prober, node, address, and port is kept; results not updated for 1 hour are deleted.

### Nodes that also probe

1. In the node list, click the node's name, or **Actions** → **Details** (`/clusters/nodes/<node ID>`).
2. Turn on **Also probes**.

| Item | Behavior |
| --- | --- |
| Region | The region of the node's node group; without one the switch cannot be turned on and shows **The node group has no region**; a switch already on can still be turned off |
| Probing | The node runs the same probes with its own certificate and skips itself; its results are marked **Node** in the **Prober** column |
| Stopping | Turning the switch off deletes its results; once the node is disabled or its node group loses its region, the console no longer accepts its probes |
| Audit | `node.set_probe` |

### Probe identity

| Item | Behavior |
| --- | --- |
| Certificate | Signed by the node channel's internal CA, `CN=<probe ID>`, `O=Edgeweir Probe`, client authentication only, valid for 30 days; the probe renews it once less than a third remains, audited as `probe.certificate_renew` |
| Separation | Probe certificates can only call `ProbeService`, never the node RPCs; node certificates cannot enroll or renew probes |
| Private key | Generated on the probe host and kept in its state directory (`/var/lib/edgeweir-probe` by default, 0600); it never leaves the host |

## Node metrics

Nodes with `metrics-v1` (Linux) report host metrics in every heartbeat (15 seconds). the **Load** and **Egress** columns of the node table show CPU and memory usage and egress; **Metrics** in the node's details shows them all with **Reported …**, or **No metrics**.

| Metric | Source |
| --- | --- |
| CPU | Whole-host CPU usage, the difference of `/proc/stat` between two heartbeats |
| Load (1 / 5 / 15 min) | `/proc/loadavg` |
| Memory | Used (`MemTotal − MemAvailable`) and total |
| Egress | Send rate of the non-loopback interfaces between two heartbeats |
| Connections | nginx active connections (`$connections_active`), without the status request itself |

The two rates are 0 in a node's first heartbeat. For a node in a container, CPU, load, and memory are the host's values and egress is the container interface's. Scheduling rules treat metrics older than 60 seconds as missing.

## Scheduling addresses and backup IPs

The **Scheduling addresses** table in a node's details: **Address**, **Level** (Primary / Backup 1–10), **Source** (Reported / Configured), **Reachability** (Reachable / Unreachable); **Auto-selected** marks candidates based on probe results. Actual answers also depend on the line, rules and publication status.

| Source | Addresses |
| --- | --- |
| Reported | Used while none are configured: the public addresses in the node's heartbeat, all primary |
| Configured | Addresses and levels the operator sets; while there are any, DNS and probes use only them. They may be private |

Configure addresses:

1. Open the node's details and click **Edit addresses** under **Scheduling addresses**.
2. Click **Add address**, enter a single IP, and select its level. Up to 32 addresses, including a primary. Bulk edit accepts one IP and an optional level per line, e.g. `192.0.2.10 0`.
3. Click **Save**. **Use reported addresses** clears every configured address.

### Nodes without a public address

A node behind NAT that reports only private addresses, with none configured, gives DNS nothing to answer with: **Status** in the node table and **Scheduling addresses** in its details are marked **No public address**.

| Item | Behavior |
| --- | --- |
| Connects from | The node's details show the source address of its enrollment and latest heartbeat connection to the console (the NAT's public address; a proxy's when the node connects through one) |
| Add source address | While editing, when the source address is public and not listed, **Add source address …** adds it to the list to save; it is never used on its own |

Saving publishes the cluster's DNS revision (reason **Binding saved**) and is audited as `node.set_addresses`. An address must be a single unicast IP: no CIDR, host name, loopback, link-local, or multicast address, and no duplicates ("Not a single unicast IP address: …").

### Reachability from the probes

| Item | Behavior |
| --- | --- |
| Failing | Among the probers that reported the address within the window (3 intervals, at least 15 seconds), more than half (a strict majority) see a loss of at least **Failure loss threshold (%)** over all its ports |
| Unreachable | Failing for **Down after (seconds)** (30 by default) |
| Reachable again | Not failing for **Up after (seconds)** (60 by default) after being unreachable |
| No results | Does not count as failing |
| Only a few regions cannot reach it | Not failing; region-scoped [scheduling rules](#scheduling-rules) handle it |

Only results of enabled probes and of enabled nodes that still probe count.

### Level switching

Edit the cluster to set the highest backup level (0–10, default 2). Zero allows primary only. Gaps such as 0/3/7 are valid. Existing lists without a primary keep their lowest level until edited. Auto DNS now selects A and AAAA independently. If only IPv6 fails, IPv4 stays on 0 while IPv6 can use 3. All reachable peers at the selected level answer. The preview assumes unmeasured addresses are reachable. Check the provider read-back and allow for the record TTL. Tier links still use a single lowest reachable level, preferring IPv4 within it.

Before reducing the limit, review the affected nodes, DNS lines and backup rules, then move addresses explicitly. Before downgrading, export clusters, nodes and DNS bindings, including overrides. Reorder to levels 0–2 with at most eight addresses per node and override, restore the limit to 2, verify applied A/AAAA records at the authoritative server and compare an old reader with the export. Keep a database backup. Each listening port probes every address, up to 10,000 targets per round.

| Case | Addresses DNS uses |
| --- | --- |
| Normal | The reachable addresses of the lowest level that has any |
| Primary unreachable | The next level with a reachable address; back to primary once it is reachable again |
| Every level unreachable | The node has no address; its line may fall below its minimum of healthy addresses and use its [backup node groups](dns.en.md#backup-node-groups); if still empty, the [mass removal protection](dns.en.md#mass-removal-protection) keeps the previous records |
| A **Switch to backup IP** action in effect | Advance once from each family’s automatic level to its next reachable level. Unchanged when the node has no reachable backup address |

Address health changes are audited under `node.address_health`. An unchanged DNS plan does not create a revision. **Target addresses** entered for a node in the DNS binding take precedence over scheduling addresses: on that line the node does not switch levels. **Manual** mode lists primary addresses only and does not follow reachability.

Example: a node has `203.0.113.10` (primary) and `198.51.100.10` (backup 1). After most probers fail to reach `203.0.113.10` for 30 seconds, DNS answers with `198.51.100.10`; after `203.0.113.10` answers again for 60 seconds, DNS moves back.

## External probe sources

Results of third-party monitoring services can decide an address's reachability together with the regional probes. Add them under **External sources** on the **Monitoring** tab of **System settings**; each source's monitors map to nodes (and one of their scheduling addresses), and their results go through the same strict majority, unreachable and recovery times.

### Providers

| Provider | How | Results | Credentials |
| --- | --- | --- | --- |
| Generic webhook | Push | Up, latency and loss per location | A signing secret the console makes (shown once) |
| UptimeRobot | Pull (API v3) | One result per monitor, status only | API key (read-only is enough) |
| Better Stack Uptime | Pull | Monitor status, newest response time per region | API token |
| Pingdom | Pull (API 3.1) | One result per check, last response time | API token |
| Checkly | Pull (API v2) and push | Newest result per run location | API key, account ID; push uses a signing secret the console makes |
| Datadog Synthetics | Pull | Newest result per location | API key, application key, site |
| Alibaba Cloud CloudMonitor site monitoring | Pull (CMS 2019-01-01) | Newest probe log per city/ISP | AccessKey ID, AccessKey secret, region |
| Tencent Cloud CAT | Pull (CAT 2018-04-09) | Newest network-quality record per city/ISP, with loss | SecretId, SecretKey |

Credentials are write-only; leave them empty when editing to keep them. Pulls follow the outbound policy and no redirects. The poll interval is at least 60 seconds (UptimeRobot's free plan allows 10 requests a minute). Alibaba Cloud counts a log as up when `errorCode` is empty or 0 and the HTTP status is below 400 (the provider does not document the rule).

### Mappings

| Field | Meaning |
| --- | --- |
| Monitor | The provider's monitor ID; **Match from provider** lists every monitor and suggests a node by an IP or node hostname in its target |
| Node | The node the results belong to |
| Address | One of the node's scheduling addresses or known IPs; with **All scheduling addresses** the results apply to each of them |

At most 2000 mappings per source; results of unmapped monitors are ignored.

### Decision

The **Decision** card sets the global mode, and each cluster may override it:

| Mode | An address is failing when |
| --- | --- |
| Internal probes only (default) | A strict majority of the regional probes fail it; external results do not count |
| External sources only | A strict majority of external results fail it (each location of each source is one prober) |
| Both must see it down | Internal and external each fail it by a strict majority; a side with no results does not fail it |
| Either sees it down | Either side fails it by a strict majority |

### Safety

| Case | Behavior |
| --- | --- |
| A source is **Failing** (its pull fails: bad credentials, rate limited, unreachable) | Its results do not count; no node is removed |
| A source is **Stale** (no successful pull or delivery for **Stale after**) | Its results do not count; the platform alert **External probe source stale** fires and resolves when data returns |
| A single result is older than **Stale after** | It does not count |
| Every node would be removed | [Mass-removal protection](dns.en.md#mass-removal-protection) applies as usual |

### Webhook

Each push source has its own URL, `POST {console URL}/api/hooks/probe-sources/{source ID}`; the secret travels in headers only.

| Item | Rule |
| --- | --- |
| Signature (generic) | `X-Edgeweir-Timestamp`: Unix seconds; `X-Edgeweir-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>." + raw body)>`, as in the console's outgoing DNS webhook |
| Signature (Checkly) | Put the secret in the Checkly webhook alert channel's **Webhook secret** (`x-checkly-signature`: hex HMAC-SHA256 of the body) and use the body template below |
| Time window | The timestamp is within 300 seconds of the console's clock; an identical replay answers 409; a result older than the stored one is ignored |
| Size and rate | At most 256 KiB and 1000 results per body; 600 requests a minute per IP, 300 per source |
| Answers | 202 `{"code":"accepted","accepted":N}`; 401 `signature_invalid` / `timestamp_invalid`; 400 `invalid_payload`; 404 for an unknown or disabled source; 413; 429 (with `Retry-After`) |

Generic body: `{"results":[{"monitor","location","up","latencyMs","lossPercent","error","checkedAt"}]}`, `monitor` and `up` required. Example: secret `ewh_example-secret-0123456789`, timestamp `1793347200`, body

```json
{"results":[{"monitor":"edge-1","location":"fra","up":true,"latencyMs":31,"lossPercent":0,"checkedAt":"2026-10-30T07:59:50Z"},{"monitor":"edge-1","location":"sin","up":false,"error":"timeout"}]}
```

signs as `v1=a3ca080d23babef56a52ca51f64e36660f83af586939717855dbe37a26019dab`.

Checkly body template:

```json
{"checkId":"{{CHECK_ID}}","alertType":"{{ALERT_TYPE}}","runLocation":"{{RUN_LOCATION}}","responseTime":"{{RESPONSE_TIME}}","startedAt":"{{STARTED_AT}}"}
```

`ALERT_FAILURE` is down; `ALERT_RECOVERY`, `ALERT_DEGRADED` and the like are up; other types (such as SSL) are ignored.

## Scheduling rules

Page: **Clusters & nodes** → select the cluster → **Scheduling** tab (`/clusters?tab=scheduling`, shown once the cluster has a node), with **Scheduling rules** on top and **Preview** below.

### Create a rule

1. Click **New rule**.
2. Fill in **Rule name**, select **Line** and **Action**, select **Match**, and fill in **Hold at least (seconds)** and **Recover after (seconds)**.
3. Under **Conditions**, select **Metric** and **Comparison** and fill in **Threshold** and **For (seconds)**; probe metrics also take **Aggregate** and **Region**. **Add condition** adds more.
4. Check that **Enabled** is on and click **Create**.
5. Verify: the rule appears under **Scheduling rules**; in **Preview** its state for every node is **Idle** or **Pending**.

The switch on a rule's row enables or disables it, **Edit rule** changes it, and deleting asks **Delete rule {name}? Its actions in effect end**.

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| Rule name | 1–100 characters | — | Name in the rule list, DNS revision reasons, and alerts |
| Line | **All lines** or a line of the cluster's DNS binding | All lines | Lines and nodes the rule applies to |
| Action | Remove the node / Switch to backup groups / Switch to backup IP | Remove the node | See [Actions](#actions) |
| Match | All conditions / Any condition | All conditions | AND / OR between conditions |
| Hold at least (seconds) | 0–86400 | 300 | Shortest time an action stays in effect |
| Recover after (seconds) | 0–86400 | 300 | How long the conditions stay clear before the action recovers |
| Enabled | On / Off | On | Disabled rules do not act on DNS and stay **Idle**; the preview marks them **Disabled** |

Each rule has 1–8 conditions:

| Field | Values | Default for a new condition | Effect |
| --- | --- | --- | --- |
| Metric | See below | CPU usage | Value compared |
| Comparison | `>`, `≥`, `<`, `≤` | `>` | — |
| Threshold | 0–10¹², in the metric's unit | 90 | — |
| For (seconds) | 0–3600 | 60 | How long the comparison must hold before the condition counts |
| Aggregate | Average / Maximum / Minimum | Average | Probe metrics only: how the probers' values combine |
| Region | **All regions** or one region | All regions | Probe metrics only: counts the probers of that region alone |

| Metric | Unit | Value |
| --- | --- | --- |
| CPU usage | % | Reported by the node |
| Load (1 min) | — | Reported by the node |
| Memory usage | % | Used / total |
| Egress bandwidth | Mbps | Reported by the node |
| Active connections | — | Reported by the node |
| Probe loss | % | Each prober's share of lost attempts over all ports of the node's primary addresses (lowest level), combined by **Aggregate** |
| Probe latency | ms | Each prober's mean of the median RTTs of the answering targets on the node's primary (lowest-level) addresses, combined by **Aggregate** |

Node metrics show **No data** when the node lacks `metrics-v1` or sent no heartbeat within 60 seconds; probe metrics show **No data** without fresh prober results. A comparison without data does not hold.

| Line | Nodes the rule looks at |
| --- | --- |
| All lines | Every enabled node of the cluster |
| One line | The enabled nodes of the line's node group; for **Remove the node** and **Switch to backup IP** also those of its backup node groups |

### Actions

| Action | Effect | Requires |
| --- | --- | --- |
| Remove the node | A matching node leaves the records of the rule's line (every line with **All lines**), and with that `all.<cluster domain>` | — |
| Switch to backup groups | When a node of the line's node group matches, the line answers with its backup node groups (the first with **Minimum healthy IPs**) | A line, with backup node groups |
| Switch to backup IP | A matching node advances to the next reachable level per family on the rule's line (or every line) | A reachable backup address on the node |

### States and timing

| State | Meaning |
| --- | --- |
| Idle | The comparisons do not hold |
| Pending | The comparisons hold, but not yet for their **For (seconds)** |
| Active | The action is in effect |
| Recovering | The comparisons no longer hold; waiting to recover |

| Phase | Rule |
| --- | --- |
| Activation | The conditions match by **Match**, each comparison having held for its **For (seconds)** |
| Holding | Once active, the action stays while the comparisons hold by **Match**, durations no longer counted |
| Recovery | When the comparisons stop holding, the state is **Recovering**; the action ends once they stayed clear for **Recover after (seconds)** and **Hold at least (seconds)** passed since activation |
| Holding again | A comparison that holds again while recovering returns the state to **Active**; the recovery wait restarts |
| Rule changes | Disabling or deleting the rule, or changing its line, match, action, or conditions, ends its actions at once and its states start over; changing only the name, hold, or recover time does not |

### Activation and recovery

| Item | Behavior |
| --- | --- |
| DNS | Every activation and recovery publishes one DNS revision of the cluster, reason **Scheduling: {rule} on {node}**, followed by the action and **Activated** or **Recovered** |
| Audit | Actor **System**: `scheduling.activate`, `scheduling.recover`, with node, action, line, condition values, and DNS revision in the metadata. Rule changes are audited as `scheduling.rule_create`, `scheduling.rule_update`, `scheduling.rule_delete` |
| Alert | Activation fires **Scheduling rule acting on a node** (`scheduling_action`, named "rule · node"); recovery resolves it; see [Cluster and DNS alerts](alerts.en.md#cluster-and-dns-alerts) |
| Protection | Removals remain subject to the [mass removal protection](dns.en.md#mass-removal-protection) |
| Rule list | **Acting on** lists the nodes in **Active** or **Recovering** |

### Evaluation

| Item | Behavior |
| --- | --- |
| Interval | Every 10 seconds per cluster: address reachability first, then every rule for every node |
| After a probe report | The clusters the report concerns are evaluated right away, at most every 2 seconds per cluster and process |
| Process | Periodic evaluation runs in a process with `ROLE=worker` or `ROLE=all`; one console process evaluates at a time |
| Writing | DNS revisions from an evaluation are written to the provider right away; propagation is bound by TTL and resolver caches |

### Preview

**Preview** shows every rule against every node it looks at under the current metrics: **Node**, **Status**, **Conditions** (current value, threshold, seconds held / required, or **No data**), and **Outcome**:

| Outcome | Meaning |
| --- | --- |
| Acts at the next evaluation | The conditions match; the next evaluation starts the action |
| Recovers at the next evaluation | Recovery is due; the next evaluation ends the action |
| In effect, recovers {time} at the earliest | The action is in effect; {time} is when **Hold at least (seconds)** ends; recovery also needs the conditions cleared for **Recover after (seconds)** |
| In effect | The action is in effect, without a recorded start time |
| No change | — |

The preview writes nothing and refreshes with the rule list.

### Examples

| Goal | Line | Condition | Action |
| --- | --- | --- | --- |
| Take a node with sustained high CPU out of DNS | All lines | CPU usage > 90% for 60 seconds | Remove the node |
| Switch a line to its backup groups when East China probes cannot reach it | `telecom-east` | Probe loss (Average · East China) ≥ 50% for 30 seconds | Switch to backup groups |
| Move a node near its egress limit to its backup IP | All lines | Egress bandwidth > 900 Mbps for 120 seconds | Switch to backup IP |

## Limits

| Item | Description |
| --- | --- |
| DNS mode | Applies only to clusters in **Automatic** DNS mode; **Manual** mode lists primary addresses only and applies neither rules nor backup node groups |
| Conditions | At most 8 per rule, combined in one all / any level |
| One report | At most 10,000 results per prober and round; a larger report is rejected whole (with more than 10,000 targets every round fails) |
| Scale | A prober's target count is the enabled nodes' scheduling addresses × listener ports. With every target unreachable, a round takes about ⌈targets / 32⌉ × attempts per round × timeout per attempt; when that exceeds the interval the next round starts right after, and decisions slow down accordingly. Probes × targets is what the console stores per round |
| Results | Only the latest result per prober, node, address, and port; no time series |
| Host metrics | Linux nodes only |
| Resolution lines | Answering with different nodes per carrier or region works only with providers that support it, see [Resolution lines](dns.en.md#resolution-lines) |
| Authoritative DNS | Edgeweir runs no authoritative DNS; scheduling writes records through provider APIs only |

## Troubleshooting

| Symptom | Cause | Action |
| --- | --- | --- |
| The probe does not appear in the list | Enrollment failed: token expired or used, CA fingerprint mismatch, node channel unreachable or TLS terminated by a proxy | Read the probe's log (`docker logs edgeweir-probe` or `journalctl -u edgeweir-probe`); generate a new token |
| The probe is **Offline** | No targets asked for or results reported within 3 intervals | Check the probe process and its network path to the node channel |
| **Targets** is 0 | No enabled node, or the cluster has no revision yet | Add nodes |
| Every result is TCP | An active node of the cluster lacks `probe-health-v1` | [Upgrade the nodes](node-upgrades.en.md) |
| Error **Unexpected status** or **TLS handshake failed** | Something other than an Edgeweir node listener answers on the address, or a device sits in front of it | Check the scheduling addresses and port forwarding |
| **Also probes** is unavailable, with **The node group has no region** | The node group has no region | Edit the node group and select a region |
| "Set a region on the node's group first" | The same, through the API | The same |
| "N probes still belong to this region" | Deleting a region that still has probes | Delete those probes first |
| "Not a single unicast IP address: …" | A scheduling address is a CIDR, a host name, a special-purpose address, or a duplicate | Enter one IP per row |
| "The rule needs a line of the cluster's DNS binding" | **Switch to backup groups** without a line, or a line missing from the binding | Select a line of the binding |
| The preview shows **No data** | The node lacks `metrics-v1` or stopped sending heartbeats, or the region has no prober online | Upgrade the node; check the probes |
| A rule is active but DNS did not change | DNS mode is not Automatic; the mass removal protection held the publication back; the node has no reachable backup address; the line has no backup node groups | Check the revisions and their reasons on the cluster's **DNS** tab |
| An address only one region cannot reach did not switch to a backup IP | Reachability is decided by a strict majority | Use a rule scoped to that region |
| An external source is **Failing** with **Invalid credentials** | Wrong credentials or missing permissions | Edit the source, enter the credentials again and **Test connection** |
| External results do not change DNS | The decision is **Internal probes only**, or the monitor is not mapped | Change the global or cluster mode under **Decision**; add a mapping |
| The webhook answers 401 `timestamp_invalid` | The sender's clock is more than 300 seconds off | Fix the sender's clock |
