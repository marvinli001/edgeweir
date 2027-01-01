/**
 * Stable error codes returned by the API (the oRPC error `code`, with the
 * listed HTTP status). Clients localize them by code; `params` name the fields
 * of the error's `data` that the message interpolates. Unknown codes fall back
 * to the server's English `message`.
 */
export const errorDefs = {
  API_SECURITY_INVALID: { status: 400, params: [] },
  API_SECURITY_IMPORT_INVALID: { status: 400, params: [] },
  API_ENDPOINT_NOT_FOUND: { status: 404, params: [] },
  UPGRADE_RELEASE_UNAVAILABLE: { status: 502, params: [] },
  RELEASE_SOURCE_REFUSED: { status: 400, params: [] },
  UPGRADE_NOT_FOUND: { status: 404, params: [] },
  /** Nodes (first 10, then "+N") that already take part in an unfinished upgrade. */
  UPGRADE_BUSY: { status: 409, params: ["nodes"] },
  /** The upgrade being cancelled has already ended. */
  UPGRADE_FINISHED: { status: 409, params: [] },
  /** Active nodes (first 10, then "+N") that are offline, out of sync or cannot self-upgrade. */
  UPGRADE_NODES_UNAVAILABLE: { status: 409, params: ["nodes"] },
  /** The node group chosen to go first has no active nodes. */
  UPGRADE_CANARY_EMPTY: { status: 409, params: [] },
  UPGRADE_TOO_MANY_NODES: { status: 409, params: ["limit"] },
  UPGRADE_NOT_READY: { status: 409, params: [] },

  DEFENSE_CONFLICT: { status: 409, params: [] },
  KEY_POLICY_CONFLICT: { status: 409, params: [] },
  ACCESS_KEY_NOT_FOUND: { status: 404, params: [] },
  ACCESS_KEY_READ_ONLY: { status: 403, params: [] },
  ACCESS_KEY_REVOKED: { status: 409, params: [] },
  ACCESS_KEY_SESSION_REQUIRED: { status: 403, params: [] },
  /** The demo account can read everything and change nothing. */
  DEMO_READ_ONLY: { status: 403, params: [] },
  /** The caller's address is outside the login allow list (settings.loginAllowList). */
  LOGIN_IP_NOT_ALLOWED: { status: 403, params: [] },
  /** A login allow list that leaves out the address saving it would lock the caller out. */
  LOGIN_ALLOW_LIST_EXCLUDES_CURRENT_IP: { status: 400, params: ["ip"] },
  /** The operator's account uses the demo account's e-mail. */
  DEMO_EMAIL_TAKEN: { status: 409, params: [] },
  SCOPE_REQUIRED: { status: 403, params: ["scope"] },
  /** MCP is switched off (mcp.setSettings). */
  MCP_DISABLED: { status: 404, params: [] },
  /** MCP clients may not call this procedure (mcpProcedureAllowed). */
  MCP_PROCEDURE_FORBIDDEN: { status: 403, params: [] },
  /** The authorization request is unknown, expired or altered; the client has to start again. */
  OAUTH_REQUEST_INVALID: { status: 400, params: [] },
  /** Authorizing an MCP client takes a signed-in browser session. */
  OAUTH_SESSION_REQUIRED: { status: 403, params: [] },
  OAUTH_APP_NOT_FOUND: { status: 404, params: [] },
  SERVICE_ACCOUNT_FORBIDDEN: { status: 403, params: [] },
  SERVICE_ACCOUNT_NOT_FOUND: { status: 404, params: [] },
  SERVICE_ACCOUNT_KEY_NOT_FOUND: { status: 404, params: [] },
  SERVICE_ACCOUNT_NAME_TAKEN: { status: 409, params: ["name"] },
  IDEMPOTENCY_KEY_INVALID: { status: 400, params: [] },
  IDEMPOTENCY_KEY_MISMATCH: { status: 422, params: [] },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, params: [] },
  IDEMPOTENCY_KEY_UNSUPPORTED: { status: 400, params: [] },
  ALERT_CHANNEL_NOT_FOUND: { status: 404, params: [] },
  ALERT_CHANNEL_LIMIT: { status: 409, params: [] },
  ALERT_SEND_FAILED: { status: 502, params: [] },
  ALERT_SMTP_NOT_CONFIGURED: { status: 412, params: [] },
  /** An SMS channel used up its sends of the hour or day; retryAt is when the next fits. */
  ALERT_RATE_LIMITED: { status: 429, params: [] },
  /** The SMS provider refused the message; code is the provider's error code. */
  ALERT_SMS_REJECTED: { status: 502, params: ["code"] },
  ALERT_SUBSCRIPTION_NOT_FOUND: { status: 404, params: [] },
  SMTP_PASSWORD_REQUIRED: { status: 400, params: [] },
  SMTP_CA_INVALID: { status: 400, params: [] },
  DNS_ZONE_MISMATCH: { status: 400, params: [] },
  DNS_PROVIDER_NOT_FOUND: { status: 404, params: [] },
  DNS_TEST_DISABLED: { status: 400, params: [] },
  DNS_PROVIDER_IN_USE: { status: 409, params: [] },
  DNS_POLICY_INVALID: { status: 400, params: [] },
  DNS_REVISION_NOT_FOUND: { status: 404, params: [] },
  DNS_NOT_BLOCKED: { status: 409, params: [] },
  DNS_RECORD_CONFLICT: { status: 409, params: ["name"] },
  DNS_BINDING_CONFLICT: { status: 409, params: ["name"] },
  DNS_BINDING_IN_USE: { status: 409, params: [] },
  DNS_PROVIDER_AUTH_FAILED: { status: 400, params: [] },
  DNS_PROVIDER_ZONE_NOT_FOUND: { status: 400, params: [] },
  DNS_PROVIDER_UNREACHABLE: { status: 502, params: [] },
  DNS_PROVIDER_RATE_LIMITED: { status: 429, params: [] },
  DNS_PROVIDER_FAILED: { status: 502, params: [] },
  DNS_ADDRESS_REFUSED: { status: 400, params: [] },
  DNS_ZONES_UNSUPPORTED: { status: 400, params: [] },
  /** A binding line's resolution line that the binding's provider does not implement. */
  DNS_LINE_UNSUPPORTED: { status: 400, params: ["line"] },
  /** A requested reconciliation of a cluster's DNS waited in vain for the one in progress. */
  DNS_RECONCILE_BUSY: { status: 409, params: [] },
  RULE_INVALID: { status: 400, params: [] },
  /** The rule has no such version kept in this scope (pruned, or another site's rule). */
  RULE_VERSION_NOT_FOUND: { status: 404, params: [] },
  /** Restoring a deleted rule would exceed the rules a site (64) or the platform (32) may have. */
  RULE_LIMIT_REACHED: { status: 400, params: ["limit"] },
  /** CRS rules (first 5) that set up or evaluate the others (CRS_EVALUATION_FILES). */
  WAF_CATALOG_MISMATCH: { status: 409, params: [] },
  WAF_SETTINGS_CHANGED: { status: 409, params: [] },
  WAF_CATEGORY_UNAVAILABLE: { status: 409, params: [] },
  WAF_RULE_NOT_EXCLUDABLE: { status: 400, params: ["ids"] },
  /** A "host/path" bulk redirect source whose host is none of the site's domains. */
  BULK_REDIRECT_HOST_UNKNOWN: { status: 400, params: ["hosts"] },
  IP_LIST_NOT_FOUND: { status: 404, params: [] },
  /** A rule or cache rule condition references IP lists (`$name`) that do not exist. */
  IP_LIST_REFERENCE_UNKNOWN: { status: 404, params: ["lists"] },
  IP_LIST_NAME_TAKEN: { status: 409, params: [] },
  IP_LIST_LIMIT: { status: 409, params: [] },
  /**
   * Rules ("name (site)" for site rules), sites whose cache rules, and L4
   * applications that still use the list; the first five.
   */
  IP_LIST_IN_USE: { status: 409, params: ["users"] },
  BAN_INVALID_CIDR: { status: 400, params: [] },
  BAN_PREFIX_TOO_SHORT: { status: 400, params: ["min"] },
  BAN_EXPIRY_OUT_OF_RANGE: { status: 400, params: [] },
  BAN_PROTECTED_ADDRESS: { status: 400, params: ["address"] },
  BAN_PLATFORM_LIMIT: { status: 409, params: ["limit"] },
  BAN_NOT_FOUND: { status: 404, params: [] },
  PROTECTION_POW_DIFFICULTY: { status: 400, params: ["min"] },
  /** An interactive provider without all of its kind's secret fields (challenge-v3). */
  CHALLENGE_PROVIDER_SECRET_REQUIRED: { status: 400, params: ["fields"] },
  CERTIFICATE_NOT_FOUND: { status: 404, params: [] },
  /** A stored certificate that cannot be read. */
  CERTIFICATE_INVALID: { status: 400, params: [] },
  CERTIFICATE_CHAIN_FOREIGN_BLOCK: { status: 400, params: [] },
  /** No PEM certificate, more than 10, or one that cannot be parsed. */
  CERTIFICATE_CHAIN_UNREADABLE: { status: 400, params: [] },
  /** A private key that cannot be read, such as an encrypted one. */
  CERTIFICATE_KEY_UNREADABLE: { status: 400, params: [] },
  CERTIFICATE_KEY_MISMATCH: { status: 400, params: [] },
  /** An EC private key with explicit curve parameters instead of the curve's OID. */
  CERTIFICATE_KEY_EXPLICIT_CURVE: { status: 400, params: [] },
  /** A chain certificate whose EC key has explicit curve parameters instead of the curve's OID. */
  CERTIFICATE_CHAIN_EXPLICIT_CURVE: { status: 400, params: [] },
  /** The first certificate is a CA, or one is not issued by the next. */
  CERTIFICATE_CHAIN_ORDER: { status: 400, params: [] },
  /** Not yet valid or expired; the validity in UTC ("2026-10-02 12:00 UTC"). */
  CERTIFICATE_NOT_CURRENTLY_VALID: { status: 400, params: ["notBefore", "notAfter"] },
  CERTIFICATE_NO_DNS_NAMES: { status: 400, params: [] },
  /** A leaf key other than RSA (2048 bits or more) or ECDSA P-256, P-384 or P-521. */
  CERTIFICATE_KEY_TYPE_UNSUPPORTED: { status: 400, params: [] },
  /** A certificate chosen for a site that is not issued yet or has expired. */
  CERTIFICATE_UNAVAILABLE: { status: 409, params: [] },
  /** Names a certificate or DNS zone does not cover, or HTTP-01 names no site has (first 5). */
  CERTIFICATE_DOMAIN_MISMATCH: { status: 400, params: ["domains"] },
  CERTIFICATE_BATCH_CONFLICT: { status: 409, params: [] },
  CERTIFICATE_BATCH_NOT_FOUND: { status: 404, params: [] },
  CERTIFICATE_BUSY: { status: 409, params: [] },
  /** Sites use the certificate (the first 5 names). */
  CERTIFICATE_IN_USE: { status: 409, params: ["sites"] },
  /** Layer-4 applications that terminate TLS with the certificate (first 5 names). */
  CERTIFICATE_IN_USE_BY_L4: { status: 409, params: ["apps"] },
  DNS_CREDENTIAL_NOT_FOUND: { status: 404, params: [] },
  DNS_CREDENTIAL_INVALID: { status: 400, params: [] },
  /** Certificates use the DNS credential (the first 5 names). */
  DNS_CREDENTIAL_IN_USE: { status: 409, params: ["certificates"] },
  /** HTTP-01 names that resolve to no node, or to other addresses too (first 5). */
  CERTIFICATE_DNS_NOT_POINTING: { status: 409, params: ["names"] },
  /** Clusters serving HTTP-01 names without an online node (first 5). */
  CERTIFICATE_NODES_OFFLINE: { status: 409, params: ["clusters"] },
  /** A site's client CA bundle is not 1-10 current CA certificates in PEM. */
  CLIENT_CA_INVALID: { status: 400, params: [] },
  /** Client certificates and HTTP/3 cannot be on together. */
  CLIENT_CERTIFICATE_HTTP3: { status: 400, params: [] },
  /** A custom ACME directory that could not be read or is not an ACME directory. */
  ACME_DIRECTORY_INVALID: { status: 400, params: [] },
  /** The custom ACME directory's CA certificates are not 1-10 PEM certificates. */
  ACME_DIRECTORY_CA_INVALID: { status: 400, params: [] },
  /** An EAB key id without an HMAC key (none saved for it). */
  ACME_DIRECTORY_EAB_INCOMPLETE: { status: 400, params: [] },
  /** A request for the custom CA while no custom ACME directory is configured. */
  ACME_DIRECTORY_NOT_CONFIGURED: { status: 409, params: [] },
  ACME_ACCOUNT_NOT_FOUND: { status: 404, params: [] },
  /** Certificates use the ACME account (the first 5 names). */
  ACME_ACCOUNT_IN_USE: { status: 409, params: ["certificates"] },

  SETUP_DONE: { status: 403, params: [] },
  SETUP_IN_PROGRESS: { status: 409, params: [] },
  SETUP_TOKEN_INVALID: { status: 403, params: [] },
  BOOTSTRAP_DISABLED: { status: 403, params: [] },
  BOOTSTRAP_TOKEN_INVALID: { status: 403, params: [] },
  BOOTSTRAP_CONFLICT: { status: 409, params: [] },
  BOOTSTRAP_ACKNOWLEDGED: { status: 409, params: [] },
  BOOTSTRAP_RECOVERY_EXPIRED: { status: 410, params: [] },
  CLUSTER_NOT_FOUND: { status: 404, params: [] },
  CLUSTER_SITE_LIMIT: { status: 409, params: ["limit"] },
  /** `nodes`: active nodes lacking the features (first 5). */
  NODE_CAPABILITY_REQUIRED: { status: 409, params: ["features", "nodes"] },
  CLUSTER_NAME_TAKEN: { status: 409, params: ["name"] },
  CLUSTER_NOT_EMPTY: { status: 409, params: ["nodes", "sites"] },
  CLUSTER_NODE_EXTENSION_IN_USE: { status: 409, params: ["extensions"] },
  NO_CLUSTER: { status: 412, params: [] },
  NODE_GROUP_NOT_FOUND: { status: 404, params: [] },
  NODE_GROUP_NAME_TAKEN: { status: 409, params: ["name"] },
  NODE_GROUP_IS_DEFAULT: { status: 409, params: [] },
  NODE_GROUP_CLUSTER_MISMATCH: { status: 400, params: [] },
  REGION_NOT_FOUND: { status: 404, params: [] },
  REGION_CODE_TAKEN: { status: 409, params: ["code"] },
  /** Probes are bound to the region; delete or move them first. */
  REGION_IN_USE: { status: 409, params: ["probes"] },
  PROBE_NOT_FOUND: { status: 404, params: [] },
  PROBE_SOURCE_NOT_FOUND: { status: 404, params: [] },
  /** A field the provider's catalog entry does not have, misses or rejects. */
  PROBE_SOURCE_FIELD_INVALID: { status: 400, params: ["field"] },
  /** A poll interval below the provider's minimum (seconds). */
  PROBE_SOURCE_POLL_TOO_FAST: { status: 400, params: ["min"] },
  PROBE_SOURCE_LIMIT: { status: 409, params: ["limit"] },
  /** The provider's API failed (reason: auth_failed, rate_limited, unreachable, refused, …). */
  PROBE_SOURCE_UNAVAILABLE: { status: 502, params: ["reason"] },
  /** The provider takes no webhook, or its secret is the provider's own (entered, not made). */
  PROBE_SOURCE_WEBHOOK_UNSUPPORTED: { status: 409, params: [] },
  /** A mapping names a monitor twice, an unknown node, or an address that is not the node's. */
  PROBE_SOURCE_MAPPING_INVALID: { status: 400, params: ["monitor"] },
  /** A node probes from its node group's region; the group has none. */
  NODE_REGION_REQUIRED: { status: 409, params: [] },
  /** A scheduling address that is not a single unicast IP literal. */
  NODE_ADDRESS_CONFLICT: { status: 409, params: [] },
  NODE_ADDRESS_LIMIT: { status: 409, params: ["level", "node"] },
  PROBE_TARGET_LIMIT: { status: 409, params: ["count", "limit"] },
  NODE_ADDRESS_INVALID: { status: 400, params: ["address"] },
  SCHEDULING_RULE_NOT_FOUND: { status: 404, params: [] },
  /** A rule the cluster cannot evaluate (e.g. backup_group without a line, an unknown line). */
  SCHEDULING_RULE_INVALID: { status: 400, params: [] },
  NODE_NETWORK_COUNTERS_REQUIRED: { status: 409, params: [] },
  NODE_NETWORK_COUNTERS_STALE: { status: 409, params: [] },
  NODE_NETWORK_INTERFACE_UNKNOWN: { status: 400, params: [] },
  NODE_NETWORK_RESET_REQUIRED: { status: 409, params: [] },
  NODE_TRAFFIC_LIMIT_REACHED: { status: 409, params: [] },
  NODE_NOT_FOUND: { status: 404, params: [] },
  /** A decommission of the node is already waiting for the node. */
  NODE_DECOMMISSION_PENDING: { status: 409, params: [] },
  /** A disabled node pulls no tasks: enable it, or delete it. */
  NODE_DECOMMISSION_DISABLED: { status: 409, params: [] },
  NODE_DECOMMISSION_NOT_PENDING: { status: 409, params: [] },
  /** The name is not one an earlier node channel URL left in the certificate. */
  NODE_CHANNEL_NAME_NOT_FOUND: { status: 404, params: [] },
  /** Nodes and probes may still connect with the name. */
  NODE_CHANNEL_NAME_IN_USE: { status: 409, params: ["nodes", "probes"] },
  /** Nodes and probes may still connect through the WebSocket entry. */
  NODE_CHANNEL_WEBSOCKET_IN_USE: { status: 409, params: ["nodes", "probes"] },
  /** The entry stays open: EDGEWEIR_NODE_API_WEBSOCKET or the current URL needs it. */
  NODE_CHANNEL_WEBSOCKET_REQUIRED: { status: 409, params: [] },
  ENROLLMENT_TOKEN_NOT_FOUND: { status: 404, params: [] },
  /** The SSH install run does not exist: never started, expired, or lost with a console restart. */
  SSH_INSTALL_NOT_FOUND: { status: 404, params: [] },
  /** Too many SSH install runs have not finished yet. */
  SSH_INSTALL_TOO_MANY_RUNS: { status: 409, params: ["limit"] },
  /** The same host and port appear twice in one run. */
  SSH_INSTALL_DUPLICATE_HOST: { status: 400, params: ["host"] },
  /** The run is still running: retry once it ended. */
  SSH_INSTALL_BUSY: { status: 409, params: [] },
  /** No failed or canceled host to retry. */
  SSH_INSTALL_NOTHING_TO_RETRY: { status: 409, params: [] },
  /** The private key could not be read (not OpenSSH, PEM or PPK). */
  SSH_PRIVATE_KEY_INVALID: { status: 400, params: [] },
  /** The private key is encrypted and the passphrase is missing or wrong. */
  SSH_PRIVATE_KEY_PASSPHRASE: { status: 400, params: [] },
  SSH_AGENT_UNAVAILABLE: { status: 409, params: [] },
  SSH_JUMP_REQUIRED: { status: 400, params: [] },
  TEMPLATE_NOT_FOUND: { status: 404, params: [] },
  TEMPLATE_CONFLICT: { status: 409, params: [] },
  TEMPLATE_BINDING: { status: 422, params: [] },
  TEMPLATE_UNSAFE: { status: 422, params: [] },
  TEMPLATE_CONFIRM: { status: 422, params: [] },
  TEMPLATE_INACTIVE: { status: 409, params: [] },
  DIAGNOSTIC_TIMEOUT: { status: 503, params: [] },
  DIAGNOSTIC_BUSY: { status: 409, params: [] },
  DIAGNOSTIC_CHANGED: { status: 409, params: [] },
  DIAGNOSTIC_RATE_LIMITED: { status: 429, params: [] },
  DIAGNOSTIC_NOT_FOUND: { status: 404, params: [] },
  SITE_NOT_FOUND: { status: 404, params: [] },
  CACHE_RULE_PRIORITY_DUPLICATE: { status: 400, params: ["priority"] },
  SITE_DISABLED: { status: 409, params: [] },
  UPDATED_AT_MISMATCH: { status: 409, params: [] },
  DOMAIN_IN_USE: { status: 409, params: ["domains"] },
  /** A Unicode (or xn--) host name that UTS #46 or the LDH rules refuse. */
  DOMAIN_INVALID: { status: 400, params: ["domain"] },
  /** The CNAME prefix is taken, still resolving for another site or application, or a DNS record name. */
  CNAME_PREFIX_CONFLICT: { status: 409, params: ["prefix"] },
  CNAME_PREFIX_INVALID: { status: 400, params: ["prefix"] },
  /** The default site for unknown hosts is not an enabled site of the cluster. */
  DEFAULT_SITE_INVALID: { status: 400, params: [] },
  /** Unknown SNI can only get the default site's certificate when it has one. */
  DEFAULT_SITE_CERTIFICATE_REQUIRED: { status: 409, params: [] },
  REVISION_NOT_FOUND: { status: 404, params: [] },
  ROLLOUT_NOT_ACTIVE: { status: 409, params: [] },
  ROLLBACK_RESOURCE_UNAVAILABLE: { status: 409, params: [] },
  OBS_INVALID: { status: 409, params: [] },
  OBS_RATE_LIMITED: { status: 429, params: [] },
  S3_SECRET_REQUIRED: { status: 400, params: ["accessKeyId"] },
  ORIGIN_ADDRESS_FORBIDDEN: { status: 400, params: ["address", "range"] },
  /** originSettings.grpc on a pool whose protocol towards the origins is not http2. */
  STREAM_POLICY_CONFLICT: { status: 409, params: ["policy", "field", "source"] },
  STREAM_PREVIEW_STALE: { status: 409, params: [] },
  ORIGIN_GRPC_REQUIRES_HTTP2: { status: 400, params: [] },
  /** originSettings.tlsTrust originCa with tlsVerify off. */
  ORIGIN_TLS_TRUST_REQUIRES_VERIFY: { status: 400, params: [] },
  /** originSettings.tlsTrust originCa on a site with S3 origins, which use public certificates. */
  ORIGIN_CA_S3: { status: 400, params: [] },
  /** origins[].proxyProtocolVersion on an S3 origin: object storage does not read PROXY protocol. */
  ORIGIN_PROXY_PROTOCOL_S3: { status: 400, params: [] },
  /** The Origin CA has not been created. */
  ORIGIN_CA_NOT_FOUND: { status: 409, params: [] },
  /** The origin client CA has not been created. */
  ORIGIN_CLIENT_CA_NOT_FOUND: { status: 409, params: [] },
  /** Starting a rotation of an origin authority while one is under way. */
  CA_ROTATION_IN_PROGRESS: { status: 409, params: [] },
  /** A rotation step that does not apply to the rotation's current state. */
  CA_ROTATION_STEP_UNAVAILABLE: { status: 409, params: [] },
  /** Retiring the previous origin client CA while clusters (first 5, then "+N") still present its certificates. */
  CA_ROTATION_INCOMPLETE: { status: 409, params: ["clusters"] },
  /** Cancelling an Origin CA rotation after the new CA issued certificates that are still valid. */
  CA_ROTATION_IN_USE: { status: 409, params: ["count"] },
  ORIGIN_CERTIFICATE_NOT_FOUND: { status: 404, params: [] },
  ORIGIN_CERTIFICATE_REVOKED: { status: 409, params: [] },
  /** A CSR that cannot be read, whose signature fails, or with a key other than RSA 2048-4096 or ECDSA P-256 / P-384. */
  ORIGIN_CERTIFICATE_CSR_INVALID: { status: 400, params: [] },
  /** An uploaded certificate the Origin CA issued: those are for origins only, never for visitors. */
  CERTIFICATE_ORIGIN_CA: { status: 400, params: [] },
  /**
   * The Host header of an origin or origin rule is not a host name or IP literal with an optional
   * port as nodes accept it (validHostHeader of @edgeweir/rule-engine).
   */
  ORIGIN_HOST_HEADER_INVALID: { status: 400, params: ["hostHeader"] },
  CACHE_TASK_NOT_FOUND: { status: 404, params: [] },
  USAGE_RANGE_INVALID: { status: 400, params: [] },
  USAGE_CURSOR_INVALID: { status: 400, params: [] },
  /** Restoring a site whose usage protection holds no action. */
  USAGE_GUARD_NOT_HELD: { status: 409, params: [] },
  /** Ending the automatic mitigation of a site that holds no Under Attack. */
  AUTO_MITIGATION_NOT_ACTIVE: { status: 409, params: [] },
  NODE_LOG_CURSOR_INVALID: { status: 400, params: [] },
  /** The node has a debug log pull that has not finished. */
  NODE_DEBUG_LOGS_BUSY: { status: 409, params: [] },
  NODE_DEBUG_LOG_NOT_FOUND: { status: 404, params: [] },
  CACHE_TASK_URL_INVALID: { status: 400, params: ["urls"] },
  CACHE_TASK_HOST_UNKNOWN: { status: 400, params: ["hosts"] },
  CACHE_TASK_HOST_INVALID: { status: 400, params: ["hosts"] },
  CACHE_TASK_TAG_INVALID: { status: 400, params: ["tags"] },
  /** An error page template over the byte limit; status names the page (404/503 for platform pages). */
  ERROR_PAGE_TOO_LARGE: { status: 400, params: ["status", "limit"] },
  /** Turning the PURGE method on needs a key (cacheSettings.purgeMethod.key). */
  PURGE_KEY_REQUIRED: { status: 400, params: [] },
  API_KEY_RATE_LIMITED: { status: 429, params: ["retryAfterSeconds"] },
  L4_FEATURE_REQUIRED: { status: 409, params: ["feature"] },
  L4_RELAY_INVALID: { status: 400, params: [] },
  L4_PROXY_TRUST_REQUIRED: { status: 400, params: [] },
  L4_APP_NOT_FOUND: { status: 404, params: [] },
  /** A cluster has at most MAX_L4_APPS_PER_CLUSTER applications. */
  L4_APP_LIMIT: { status: 409, params: ["limit"] },
  /** An application port outside every port pool of its cluster for its protocol. */
  L4_PORT_OUTSIDE_POOL: { status: 400, params: ["port"] },
  /**
   * Ports other applications of the cluster use: the protocol and port of a
   * new or changed application, or ports a pool change would leave outside
   * the pools. `apps` lists them as "name (port/protocol)".
   */
  L4_PORT_IN_USE: { status: 409, params: ["apps"] },
  /** A port of the cluster's HTTP(S) listeners in a pool or an application. */
  L4_PORT_RESERVED: { status: 400, params: ["port"] },
  /** Port pools of a cluster sharing ports of a protocol ("from-to/protocol"). */
  L4_PORT_POOL_OVERLAP: { status: 400, params: ["pools"] },
  /** PROXY protocol (accepted or sent) on a UDP application. */
  L4_PROXY_PROTOCOL_UNSUPPORTED: { status: 400, params: [] },
  /** The ports of a cluster's layer-4 applications (ranges counted in full) exceed `limit`. */
  L4_PORT_LIMIT: { status: 409, params: ["limit"] },
  /** A port range whose last port is not above the first or that holds more than `max` ports. */
  L4_PORT_RANGE_INVALID: { status: 400, params: ["max"] },
  /** An origin without a port while the application's originPortMode is fixed. */
  L4_ORIGIN_PORT_REQUIRED: { status: 400, params: [] },
  /** TLS termination on a UDP application. */
  L4_TLS_UNSUPPORTED: { status: 400, params: [] },
  /** The chosen certificate is not issued yet or has expired. */
  L4_CERTIFICATE_UNAVAILABLE: { status: 400, params: [] },
  /** A port in both the extra HTTP and the extra HTTPS ports of a cluster. */
  LISTEN_PORT_CONFLICT: { status: 400, params: ["port"] },
  /** An extra listener port inside a port pool of the cluster ("from-to/protocol"). */
  LISTEN_PORT_IN_POOL: { status: 400, params: ["port", "pools"] },
  /** The tiered cache's port is a listener or TCP application port of these clusters (first 5 names). */
  TIER_OBSERVATION_REQUIRED: { status: 409, params: [] },
  TIER_PORT_IN_USE: { status: 409, params: ["port", "clusters"] },
  /** A listener port that sites of the cluster still use (first 5 names). */
  LISTEN_PORT_IN_USE: { status: 409, params: ["port", "sites"] },
  /** A site port that is not an HTTP (or HTTPS) listener port of its cluster. */
  SITE_PORT_UNAVAILABLE: { status: 400, params: ["port"] },
  /** A site that would be served on no port. */
  SITE_PORTS_EMPTY: { status: 400, params: [] },
  /** An HTTPS port other than 443 for a site without a certificate. */
  SITE_HTTPS_PORT_NEEDS_CERTIFICATE: { status: 400, params: ["port"] },
  /** The HTTPS redirect's port is neither 443 nor an HTTPS port of the site. */
  HTTPS_REDIRECT_PORT_INVALID: { status: 400, params: ["port"] },
  /** Domains excluded from the HTTPS redirect that the site does not have. */
  HTTPS_REDIRECT_DOMAIN_INVALID: { status: 400, params: ["domains"] },
  /** An access authentication rule's scope names a domain the site does not have. */
  AUTH_DOMAIN_UNKNOWN: { status: 400, params: ["domain"] },
  /** A new Basic user (or one of a rule that had no users stored) without a password. */
  AUTH_PASSWORD_REQUIRED: { status: 400, params: ["user"] },
  /** A URL authentication rule without a stored primary key needs one. */
  AUTH_KEY_REQUIRED: { status: 400, params: [] },
  AUTH_RULE_NOT_FOUND: { status: 404, params: [] },
  /** Only URL authentication rules (kinds A-D) sign URLs. */
  AUTH_RULE_NOT_URL: { status: 400, params: [] },
  /** A URL to sign that is not a path or an http(s) URL of one of the site's domains. */
  AUTH_SIGN_URL_INVALID: { status: 400, params: [] },
  /** A signed URL can be valid for at most the rule's validity (seconds). */
  AUTH_SIGN_VALIDITY: { status: 400, params: ["max"] },
  /** An IP list chosen as both a site block list and a site allow list. */
  SITE_LIST_CONFLICT: { status: 400, params: ["lists"] },
  /** CORS with credentials cannot allow every origin ("*"). */
  CORS_CREDENTIALS_WILDCARD: { status: 400, params: [] },
  /** Not an IPv4 or IPv6 address. */
  IP_ADDRESS_INVALID: { status: 400, params: [] },
  /** A site would carry more than `limit` tags. */
  SITE_TAG_LIMIT: { status: 400, params: ["site", "limit"] },
  SITE_TAG_NOT_FOUND: { status: 404, params: [] },
  /** Copied or cloned settings: a rule chooses an origin group the site does not have. */
  ORIGIN_GROUP_UNKNOWN: { status: 400, params: ["group", "rule"] },
  /** Copied settings: the HTTPS redirect, HSTS or client certificates on a site without a certificate. */
  HTTPS_REQUIRES_CERTIFICATE: { status: 400, params: [] },
  /** `reason`: what is wrong with the package (archive, entry, manifest, size, ...), `detail` in English. */
  EXTENSION_PACKAGE_INVALID: { status: 400, params: ["reason", "detail"] },
  /** `reason`: format | header | signature | digest | identity. */
  EXTENSION_SIGNATURE_INVALID: { status: 400, params: ["reason"] },
  /** The signing key (`kid`) is not in the trust store. */
  EXTENSION_KEY_UNTRUSTED: { status: 400, params: ["kid"] },
  /** The package's publisher differs from the signing key's. */
  EXTENSION_PUBLISHER_MISMATCH: { status: 400, params: ["publisher", "keyPublisher"] },
  EXTENSION_NOT_FOUND: { status: 404, params: [] },
  EXTENSION_VERSION_NOT_FOUND: { status: 404, params: ["version"] },
  /** The active version cannot be deleted. */
  EXTENSION_VERSION_ACTIVE: { status: 409, params: ["version"] },
  /** The version is stored with a different digest. */
  EXTENSION_VERSION_EXISTS: { status: 409, params: ["version"] },
  /** `path` of the first issue and its `issue` code (required, type, enum, min, max, pattern, format, unknown, unique). */
  EXTENSION_CONFIG_INVALID: { status: 400, params: ["scope", "path", "issue"] },
  EXTENSION_NODE_SETTINGS_INVALID: { status: 400, params: ["path", "issue"] },
  EXTENSION_SCOPE_MISMATCH: { status: 400, params: ["scope"] },
  EXTENSION_SCOPE_CHANGE: { status: 409, params: [] },
  /** Port ownership is independent of bind address and transport protocol. */
  PORT_BINDING_CONFLICT: { status: 409, params: ["port", "cluster", "owner"] },
  /** Rules read the extension's fields (first 5 rule names). */
  EXTENSION_IN_USE: { status: 409, params: ["rules"] },
  /** The extension's version needs a Lua API this console does not deliver. */
  EXTENSION_UNSUPPORTED: { status: 400, params: ["luaApi"] },
  EXTENSION_KEY_INVALID: { status: 400, params: [] },
  /** The active version's manifest has no `secret: true`. */
  EXTENSION_SECRET_NOT_SUPPORTED: { status: 400, params: [] },
  /** The active version's manifest has no `data`. */
  EXTENSION_DATA_NOT_SUPPORTED: { status: 400, params: [] },
  /** A data item over the manifest's `data` limits: `limit` max_bytes | max_items | max_total_bytes, `max` its value. */
  EXTENSION_DATA_TOO_LARGE: { status: 400, params: ["limit", "max"] },
  EXTENSION_DATA_NOT_FOUND: { status: 404, params: [] },
  EXTENSION_KEY_EXISTS: { status: 409, params: ["kid"] },
  EXTENSION_KEY_NOT_FOUND: { status: 404, params: [] },
  /** Stored versions are signed by the key. */
  EXTENSION_KEY_IN_USE: { status: 409, params: ["versions"] },
} as const satisfies Record<string, { status: number; params: readonly string[] }>;

export type ErrorCode = keyof typeof errorDefs;

export const errorCodes = Object.keys(errorDefs) as ErrorCode[];

export function isErrorCode(code: unknown): code is ErrorCode {
  return typeof code === "string" && Object.hasOwn(errorDefs, code);
}

/**
 * Why a config revision was published. Stored as `reason_code` + params; the
 * UI renders it per locale, `reasonText` gives the English form for the API.
 */
export const revisionReasonDefs = {
  rules_updated: { params: [], en: "rules and IP lists updated" },
  certificate_updated: { params: ["site"], en: "certificate policy for {site} updated" },
  acme_challenge_updated: { params: [], en: "ACME challenge updated" },
  cluster_created: { params: ["cluster"], en: "cluster {cluster} created" },
  site_created: { params: ["site"], en: "site {site} created" },
  site_updated: { params: ["site"], en: "site {site} updated" },
  site_deleted: { params: ["site"], en: "site {site} deleted" },
  site_purged: { params: ["site"], en: "site {site} purged" },
  site_enabled: { params: ["site"], en: "site {site} enabled" },
  site_disabled: { params: ["site"], en: "site {site} disabled" },
  rollback: { params: ["revision"], en: "rollback to revision {revision}" },
  rollout_rollback: {
    params: ["revision"],
    en: "canary of revision {revision} rolled back",
  },
  origin_allow_list_updated: { params: [], en: "origin allow list updated" },
  site_protection_updated: { params: ["site"], en: "protection of {site} updated" },
  platform_protection_updated: { params: [], en: "global Under Attack updated" },
  cc_template_updated: { params: [], en: "CC template updated" },
  challenge_keys_rotated: { params: [], en: "challenge keys rotated" },
  session_ticket_keys_rotated: { params: [], en: "TLS session ticket keys rotated" },
  site_waf_updated: { params: ["site"], en: "OWASP CRS of {site} updated" },
  site_error_pages_updated: { params: ["site"], en: "error pages of {site} updated" },
  site_maintenance_updated: { params: ["site"], en: "maintenance of {site} updated" },
  site_auth_updated: { params: ["site"], en: "access authentication of {site} updated" },
  site_access_control_updated: { params: ["site"], en: "access control of {site} updated" },
  site_ai_crawl_updated: { params: ["site"], en: "AI crawl control of {site} updated" },
  ai_crawl_updated: { params: [], en: "global AI crawl control updated" },
  cluster_cache_updated: { params: [], en: "cache zone updated" },
  node_cache_updated: { params: ["node"], en: "cache size of node {node} updated" },
  node_addresses_updated: { params: ["node"], en: "scheduling addresses of node {node} updated" },
  error_pages_updated: { params: [], en: "platform error pages updated" },
  recompiled: { params: [], en: "configuration recompiled after an upgrade" },
  l4_app_created: { params: ["app"], en: "L4 application {app} created" },
  l4_app_updated: { params: ["app"], en: "L4 application {app} updated" },
  l4_app_deleted: { params: ["app"], en: "L4 application {app} deleted" },
  listen_ports_updated: { params: [], en: "listener ports updated" },
  client_ip_updated: { params: [], en: "client address setting updated" },
  unknown_hosts_updated: { params: [], en: "unknown host settings updated" },
  connection_limits_updated: { params: [], en: "connection limits updated" },
  greylist_challenge: { params: [], en: "challenge keys for the greylist" },
  sites_enabled: { params: ["count"], en: "{count} sites enabled" },
  sites_disabled: { params: ["count"], en: "{count} sites disabled" },
  sites_deleted: { params: ["count"], en: "{count} sites deleted" },
  site_template_applied: { params: ["site"], en: "template applied to {site}" },
  sites_template_applied: { params: ["count"], en: "template applied to {count} sites" },
  site_template_restored: { params: ["site"], en: "template change restored on {site}" },
  site_settings_copied: { params: ["site", "source"], en: "settings of {source} copied to {site}" },
  site_cloned: { params: ["site", "source"], en: "site {site} cloned from {source}" },
  usage_limit_reached: { params: ["site"], en: "usage limit of {site} reached" },
  usage_limit_released: { params: ["site"], en: "usage protection of {site} lifted" },
  auto_mitigation_started: {
    params: ["site"],
    en: "automatic mitigation turned on Under Attack for {site}",
  },
  development_mode_on: { params: ["site"], en: "development mode of {site} on" },
  development_mode_off: { params: ["site"], en: "development mode of {site} off" },
  development_mode_expired: { params: ["site"], en: "development mode of {site} ended" },
  auto_mitigation_ended: {
    params: ["site"],
    en: "automatic mitigation turned off Under Attack for {site}",
  },
  origin_certificate_revoked: { params: [], en: "origin certificate revoked" },
  origin_client_certificate_rotated: { params: [], en: "origin client certificate replaced" },
  origin_ca_rotation_started: { params: [], en: "Origin CA rotation started" },
  origin_ca_rotation_cancelled: { params: [], en: "Origin CA rotation cancelled" },
  origin_ca_retired: { params: [], en: "previous Origin CA retired" },
  tiered_cache_updated: { params: [], en: "tiered cache updated" },
  tier_selection_changed: { params: ["count"], en: "upper tiers of {count} sites changed" },
  extension_updated: { params: ["extension"], en: "extension {extension} updated" },
  extension_removed: { params: ["extension"], en: "extension {extension} uninstalled" },
  site_extension_updated: {
    params: ["extension", "site"],
    en: "extension {extension} of {site} updated",
  },
  extensions_settings_updated: { params: [], en: "extension kill switch updated" },
} as const satisfies Record<string, { params: readonly string[]; en: string }>;

export type RevisionReasonCode = keyof typeof revisionReasonDefs;

export const revisionReasonCodes = Object.keys(revisionReasonDefs) as RevisionReasonCode[];

export type ReasonParams = Record<string, string | number>;

export function reasonText(code: RevisionReasonCode, params: ReasonParams): string {
  return revisionReasonDefs[code].en.replace(/\{(\w+)\}/g, (_, key: string) =>
    String(params[key] ?? ""),
  );
}
