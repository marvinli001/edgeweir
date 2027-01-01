export function isStatusObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Check persisted reports too, including those written before the per-site protocol. */
export function checkSidecarEvidence(
  sidecar: Record<string, unknown>,
  revision: number | null,
  sites: number,
) {
  const status = sidecar.status;
  const receipts = sidecar.receipts;
  const current =
    revision !== null &&
    sites > 0 &&
    sites <= 512 &&
    sidecar.state === "running" &&
    (!isStatusObject(status) || !("revision" in status) || status.revision === revision) &&
    isStatusObject(receipts);
  if (!current) delete sidecar.receipts;
  const verified =
    current && isStatusObject(status) && status.revision === revision && status.receipts === 1;
  if (isStatusObject(status) && (!verified || status.binding_lease !== 1))
    delete status.binding_lease;
  // An empty site has a process to verify but no loaded data digest.
  if (
    !verified ||
    sidecar.isolated !== true ||
    sidecar.isolation_mode !== "per-site" ||
    sidecar.isolation_verified !== true ||
    sidecar.verified_sites !== sites ||
    status.sites !== sites ||
    typeof status.failed_sites !== "number" ||
    !Number.isInteger(status.failed_sites) ||
    status.failed_sites < 0 ||
    status.failed_sites + Object.keys(receipts).length > sites
  ) {
    if (sidecar.isolated !== false) delete sidecar.isolated;
    if (sidecar.isolation_verified !== false) delete sidecar.isolation_verified;
    delete sidecar.verified_sites;
  }
}
