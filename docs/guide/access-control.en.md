# Access control

Access authentication (Basic, forward, signed URLs A–D), access control (site lists, geo, CORS, hotlink, UA, WebSocket, headers), encoded paths, IP check.

## Concepts

| Term | Definition |
| --- | --- |
| Authentication rule | One access authentication setting of a site: kind, scope and the kind's settings. At most 16 per site, matched in order. |
| Scope | Which requests a rule checks: domains, path prefixes, extensions and excluded path prefixes; all empty means every request. |
| Basic authentication | The browser asks for a user name and password (RFC 7617). |
| Forward authentication | The node sends some of the request's headers to an authentication service and lets the request through or refuses it by the answer. |
| Signed URL | The link carries a timestamp and a signature that the node checks with a key, with a validity; used for paid or time-limited downloads and videos. |
| Signature | A lowercase hexadecimal `md5` digest (32 characters) of the path, the timestamp and the key. |
| Site lists | IP lists a site chooses: addresses on its block lists get 403 on that site; addresses on its allow lists skip some of its checks. |
| Access control | The settings of the sections "Site lists" to "Security headers", each card with its own switch and Save. |

Except for WebSocket origins, these checks run before the rule phases and the cache lookup, and apply to cache hits too; CORS and security headers are added to responses.

## Add a rule

1. Open **Sites → (site) → Access control** and click "Add rule" on the "Access authentication" card.
2. Choose the "Type" ("Basic", "Forward authentication", "Signed URL A" to "Signed URL D"), fill in the scope and the kind's settings as below, then click "Done".
3. Order the rules with "Move up" and "Move down"; turn rules on and off with their "Enabled" switch.
4. Click "Save". The console publishes a configuration revision (reason "Access authentication of {site} updated"); nodes hot-update without an nginx reload.

While an active node of the cluster lacks the capability `access-auth-v1`, the card shows "Some nodes in the cluster do not support it"; a site without saved rules cannot add any, while saved rules can still be changed or removed.

## Scope and selection

| Field | Values | Match |
| --- | --- | --- |
| Domains (none: all) | Any of the site's domains; others answer `AUTH_DOMAIN_UNKNOWN` | Each domain matches the request's Host as written: `a.com` exactly, `*.a.com` one label, `.a.com` any subdomain, `~pattern` the whole host |
| Path prefixes (one per line) | Starting with `/`, at most 32, each ≤ 1024 bytes, without whitespace, `?`, `#` or control characters | The path starts with one of them, ASCII case ignored (origins such as Express route `/ADMIN/` to `/admin/` by default); empty means any |
| Extensions | Separated by commas or spaces, at most 64, 1–16 lowercase letters or digits (a leading `.` is dropped) | The last path segment's extension (as the rule field `http.request.uri.path.extension`, lowercase); empty means any |
| Excluded path prefixes | As path prefixes | Paths starting with one of them are not checked; compared byte for byte |

- The path is nginx's normalized path (percent-decoded, as the rule field `http.request.uri.path`). Signed URLs of kinds B and C are matched by the path without their two signature segments.
- The origin receives the raw path the visitor sent. When it holds an encoded `/`, `\`, `.`, `%` or `;` (`%2F`, `%5C`, `%2E`, `%25`, `%3B`, in either case), a `%u` escape, a `\`, a `;`, a `#`, or a `.` or `..` segment, or starts with `//`, the origin may route it elsewhere than the normalized path (`/admin/..%2Fx` is `/x` on the node, but under `/admin/` at a Go ServeMux origin). Such a request:
  - is inside every rule's path prefixes and extensions, no excluded prefix applies to it, and it is not cached;
  - gets 400 (`auth-path-ambiguous`) when the domains of more than one rule cover the Host, since which rule checks it cannot be told;
  - gets 400 as well when the single rule is forward authentication, without asking the service (it decides on the path it is given, which the origin may read otherwise).
- Ordinary URLs can hold these markers too (`100%25.pdf`, `;jsessionid=`); paths whose origin reads `%2F` or `;` as they are can be listed as [encoded path exceptions](#encoded-path-exceptions).
- No excluded prefix applies to a raw path with `//` inside (the node merges slashes, while an origin that keeps the empty segment may hand `/admin//public/x` to its `/admin/` handler); its scope and caching still follow the merged path.
- **The first enabled rule whose scope the request matches decides**; later rules are not looked at. Disabled rules are not sent to nodes. Path prefixes ignore case: with an origin that does not (S3, Go, Django), `/TEAM/x` matches an earlier `/team/` rule while the origin treats it as another resource, so put the stricter rule first.
- The identity headers rules set (Basic's `X-Auth-User`, forward authentication's "Response headers copied to the origin") are removed from the request before the rule is picked: a visitor's own values neither reach the origin nor show in the rules' `http.request.headers.*`. Those of disabled and deleted rules are removed as well, from every request of the site (the console keeps the header names a site has used, at most 64 no longer in use, the oldest dropped first; nodes 1.1.0 and later, earlier nodes remove those of the enabled rules only).
- Once the origin no longer trusts them, click "Stop removing" on the "Headers of former rules still removed" line at the bottom of the "Access authentication" card and confirm: a new configuration revision is published and `site.auth_identity_forget` audited; headers the current rules (disabled ones included) set are not affected. The button is disabled while there are unsaved changes.
- Domains removed from the site are left out of scopes when they are sent to nodes; when that leaves a scope without domains, the rule covers every domain of the site (more requests are authenticated, never fewer).

## Order

| Order | Step |
| --- | --- |
| 1 | The probes' health endpoint, CDN-Loop, the node certificates' HTTP-01, the site by Host, SNI check, client certificates, dynamic bans (global bans, and site bans for addresses not on the site's allow lists; addresses on a global allow list and trusted proxies are never banned), the PURGE method |
| 2 | Identity headers removed and the authentication rule chosen; signed URLs are parsed and **their signature removed** (maintenance, CC, the rules, the cache key, purges and the origin then see the URI without it) |
| 3 | Maintenance, CC counting, the reserved prefix `/.edgeweir/` |
| 4 | The global allow and block lists |
| 5 | [Site block lists](#site-lists) |
| 6 | [Geo access](#geo-access) |
| 7 | [CORS](#cors) preflights answered (before authentication: browsers send preflights without credentials) |
| 8 | [Hotlink protection](#hotlink-protection) |
| 9 | [User agents](#user-agents) |
| 10 | **Authentication**: a plain HTTP request the site's Force HTTPS redirects is redirected first (with its URL and signature), so credentials never travel unencrypted; then the kind's check |
| 11 | Rule phases, CC bans of single clients, Under Attack and CC challenges, [WebSocket origins](#websocket-origins-and-idle-timeout), cache lookup and the origin |
| 12 | Responses: [CORS](#cors) headers, [security headers](#security-headers), then the rules of the response-transform and compression phases (rules may change or remove both) |

- ACME HTTP-01 requests, the reserved prefix `/.edgeweir/` and the node's local prefetch requests are not authenticated and skip steps 5–9; local prefetch requests skip the WebSocket origin check. A prefetched signed URL loses its signature too and fills the same cached object; prefetch responses get the headers as usual.
- Config rules that override Force HTTPS run after authentication and do not affect the redirect of step 10.
- Access control (geo, hotlink, user agents) and maintenance mode decide on the normalized path as well; for an ambiguous raw path (see [Scope and selection](#scope-and-selection)) or one with `//` inside, their excluded prefixes, the hotlink redirect target's exemption and maintenance mode's allowed paths do not apply.

## Basic authentication

| Field | Values | Default |
| --- | --- | --- |
| Realm | 1–64 characters without `"`, `\` or control characters; sent in `WWW-Authenticate` | The site's name (without `"`, `\` and control characters; `Restricted` when that is empty) |
| Users | 1–100, no user name twice. User names 1–64 printable ASCII characters without spaces or `:`; passwords 8–128 characters without control characters | One |
| Keep Authorization towards the origin | On / off | Off (removed) |
| Send X-Auth-User to the origin | On / off; when on it always replaces the visitor's own header of that name | Off |

| Item | Behavior |
| --- | --- |
| Passwords | Only salted hashes are stored: PBKDF2-HMAC-SHA256, 16-byte random salt, 10000 iterations, envelope-encrypted, delivered over the node channel; the UI and the API return user names only, and password fields show "Saved; leave empty to keep it" |
| Changes | An existing user's empty password keeps it; new and renamed users need a password ("User {user} needs a password") |
| Refusal | 401, `WWW-Authenticate: Basic realm="…", charset="UTF-8"`, `X-Edgeweir-Error: auth-required`, with the site's 401 error page (else its "Other 4xx" page, else the built-in page). A 401 page set to redirect is replaced by the "Other 4xx" page or the built-in page; the status stays 401 (browsers ask for credentials on a 401 only) |
| Allowed | By default `Authorization` is removed from the request to the origin and the request is cached as usual; when kept, the usual rule applies: requests with `Authorization` are cached only when a cache rule allows it |
| Node caches | Successes are shared by all workers of the node for 60 s, failures kept per worker for 10 s; keyed by the decoded user name and password (SHA-256) and the secret's version, so other spellings of the Basic scheme (case, spaces) share one result; changing a password or removing a user ends old results at once |
| Unknown users | Cost one hash of 10000 iterations as well, as long as a known user |
| Limits | Hashing holds the node's worker, so every verification counts before it hashes (results kept do not): per site, 10 in 10 seconds for one client network (an IPv4 address or an IPv6 /64), 100 in 10 seconds for its wider network (IPv4 /24, IPv6 /48), 20 per second per site on a node and 50 per second per node; beyond them 429 (`auth-rate-limited`, with `Retry-After`) without hashing. Successful verifications and attempts the site's or the node's limit refuses do not count against the client's networks |

Check:

```bash
curl -sI -H 'Host: www.example.com' http://<node IP>/admin/
curl -sI -u alice:<password> -H 'Host: www.example.com' http://<node IP>/admin/
```

The first answers 401 with `WWW-Authenticate`, the second 200.

## Forward authentication

| Field | Values | Default |
| --- | --- | --- |
| Authentication URL | An `http://` or `https://` URL, ≤ 2048 characters, host name or IP, port 1–65535, no user information, fragment, spaces or `\`; stored in plain text and shown in the UI and the API, so put no token in its query string and let the forwarded request headers carry credentials. A special-purpose host address outside the [origin allow list](system.en.md#origin-allow-list) answers `ORIGIN_ADDRESS_FORBIDDEN` on save | — |
| Method | GET / HEAD | GET |
| Timeout (s) | 0.1–10 | 5 |
| Forwarded request headers | The visitor's header names, comma-separated, at most 16, each ≤ 64 characters; not `host`, `connection`, `upgrade`, `te`, `trailer`, `transfer-encoding`, `content-length`, `keep-alive`, `proxy-connection`, `x-original-uri`, `x-original-method`, `x-original-host`, `x-real-ip`, `x-forwarded-for` or `x-edgeweir-*` | `authorization, cookie` |
| Response headers copied to the origin | Header names of the service's answer, at most 8; not protected headers (as in header rules) | Empty |
| Cache answers (s, 0 off) | 0–300 | 0 |
| Pass redirects on | On / off | Off |
| Allow when the service fails | On / off | Off |

The request the node sends to the service:

| Item | Content |
| --- | --- |
| Path | Through the node's origin layer: the origin address policy (special-purpose addresses outside the origin allow list are refused), DNS resolution and TLS certificate verification as for origins, one try with the rule's timeout |
| Headers | The visitor's headers on the forwarded list, and the node's own `X-Original-URI` (the visitor's original request URI, signature and query included), `X-Original-Method`, `X-Original-Host`, `X-Original-URL` (`<scheme>://<Host><original URI>`), `X-Forwarded-Method`, `X-Forwarded-Proto`, `X-Forwarded-Host`, `X-Forwarded-Uri` (the names services such as Authelia read), `X-Real-IP` and `X-Forwarded-For` (both just the visitor's IP, as `ip.src`) and `CDN-Loop`; these never carry the visitor's own values, also when they are on the forwarded list; no other header |
| Body | None |

| Answer | What the node does |
| --- | --- |
| 2xx | Lets the request through; the copied response headers the answer carries are set on the request to the origin, the ones it lacks are removed from it (visitors cannot send their own) |
| 401, 403 | Passed on: status, `WWW-Authenticate`, `Content-Type` and body (the site's error page when the body is over 64 KiB), `Cache-Control: no-store`, `X-Edgeweir-Error: auth-denied` |
| 3xx | With "Pass redirects on": status and `Location` (login redirects), with `Cache-Control: no-store` and `X-Edgeweir-Error: auth-denied`; otherwise as other 4xx |
| Other 4xx | 403 (error page, `auth-denied`) |
| 5xx, connection failures, timeouts, refused addresses | The service is unavailable: 503 (error page, `auth-unavailable`); with "Allow when the service fails" the request continues without authentication, and the "Response headers copied to the origin" are removed from the origin request (visitors cannot send their own). At most one NOTICE nginx error log line per rule and node every 60 seconds (site ID, rule ID and status) |

> [!WARNING]
> Cached answers are keyed by the rule, the authentication URL and the forwarded request headers (names and values) only, not by path or visitor IP. Do not cache answers when the service decides by path or IP. Only 2xx, 401 and 403 answers are cached.

## Signed URLs A–D

| Kind | URL | Signature |
| --- | --- | --- |
| A | `path?sign=timestamp-rand-signature` | `md5(path@timestamp@rand@key)` |
| B | `/timestamp/signature/path` | `md5(path@timestamp@key)` |
| C | `/signature/timestamp/path` | `md5(path@timestamp@key)` |
| D | `path?sign=signature&t=timestamp` | `md5(path@timestamp@key)` |

| Field | Values | Default |
| --- | --- | --- |
| Primary key | 16–128 printable ASCII characters (no spaces); "Generate" makes 32 letters and digits in the browser; required for a new rule ("A signing key is required") | — |
| Backup key | As the primary key; both are accepted while rotating; "Remove backup key" removes it | None |
| Validity (s) | 1–31536000 | 1800 |
| Clock skew allowed (s) | 0–600 | 300 |
| Signature parameter (A, D) | 1–32 letters, digits, `_` or `-` | `sign` |
| Time parameter (D) | As above, not the signature parameter | `t` |

| Item | Behavior |
| --- | --- |
| Path | The visitor's raw path: the request line's part before `?`, percent-encoding as sent; for B and C the part after the two segments (it must start with `/`) |
| Timestamp | Decimal Unix seconds (1–12 digits); valid from `timestamp − skew` to `timestamp + validity + skew` |
| Signature, rand | The signature is 32 lowercase hexadecimal characters; rand (A) 1–64 letters or digits |
| Parameters | The first of several parameters of one name counts; all of them are removed; values are not decoded |
| Comparison | Both keys are computed and compared with the signature in constant time |
| Removal | A and D lose their signature parameters (other parameters keep their order); B and C their two segments. The cache key, purges, rules and the origin see the URI without the signature, so different signatures of one object share its cached copy |
| B and C normalization | nginx's normalized path must start with the same two segments (`/1661824870/<signature>/a/../b` normalizes to `/1661824870/<signature>/b`, `/b` once removed); otherwise there is no signature |
| Refusal | 403 with the site's error page: a missing, malformed or wrong signature is `auth-denied`, an expired one or a timestamp ahead `auth-expired` |
| Keys | Envelope-encrypted, delivered over the node channel; the UI and the API only tell whether a backup key is set. A generated key shows once ("Shown once; copy it before saving") |

Example: key `123456`, timestamp `1661824870`, rand `c6d1a57067b21f7b`, path `/images/test.jpg`:

```text
A  /images/test.jpg?sign=1661824870-c6d1a57067b21f7b-0baac47b6c2ad519bb1bfe7babff37a3
B  /1661824870/64bf8671521f2a61a3b64691fde82729/images/test.jpg
C  /64bf8671521f2a61a3b64691fde82729/1661824870/images/test.jpg
D  /images/test.jpg?sign=64bf8671521f2a61a3b64691fde82729&t=1661824870
```

Signing in your own application (D):

```bash
ts=$(date +%s); path=/images/test.jpg
sign=$(printf '%s@%s@%s' "$path" "$ts" "$KEY" | openssl md5 | awk '{print $NF}')
echo "https://www.example.com${path}?sign=${sign}&t=${ts}"
```

### Sign a URL in the console

1. Click the link icon "Sign a URL" next to a saved signed URL rule (disabled while there are unsaved changes: save first).
2. Fill in "Path or URL": a path starting with `/`, or an `http(s)` URL of one of the site's domains (≤ 4096 characters, a query allowed); and "Valid for (s)" (1 second up to the rule's validity, the rule's validity by default).
3. Click "Sign". The console computes the signed URL with the rule's primary key and shows it with "Expires {time}"; nothing is stored or sent to nodes. For a link that expires after P seconds the console takes the timestamp `now − (the rule's validity − P)`; kind A gets a random rand of 16 hexadecimal digits.

| Error | Cause |
| --- | --- |
| "Enter a path starting with / or an http(s) URL of this site" | The URL's host is not a domain of the site, or it has user information or another scheme than `http(s)` |
| "Validity cannot exceed the rule's {max} seconds" | The validity is longer than the rule's |
| "Only URL authentication rules sign URLs" | The rule is not a signed URL rule |

Each signed URL is audited as `site.auth_sign_url` (rule, path and expiry, never the signature).

The expiry shown leaves out the rule's clock skew: nodes still accept the link for that many seconds after it. A link given out cannot be revoked on its own: replace the key that signed it, without keeping the old key as the backup key.

## Site lists

1. Create the lists first on the "IP lists" tab of **Access control → IP lists & bans** (of any kind: "Block", "Allow" or "Referenced by rules"; see [IP lists](rules.en.md#ip-lists)).
2. Open **Sites → (site) → Access control**, tick "Site block lists" and "Site allow lists" (at most 16 each; a list ticked on one side cannot be ticked on the other) on the "Site lists" card and click "Save".

| Item | Behavior |
| --- | --- |
| Site block lists | A client address (`ip.src`) on any of them gets 403 (`X-Edgeweir-Error: ip-blocked`) on this site only; addresses on a global allow list or on the site's allow lists excepted |
| Site allow lists | Skip the site's block lists, the site's bans (CC bans of single clients included) and greylist entries, geo, hotlink protection, user agents, and Under Attack and CC challenges |
| Not skipped | Global block lists, global bans, CORS, WebSocket origins, authentication, rules and maintenance |
| One list | Cannot be both a site block and allow list ("A list cannot be both a site block and allow list: …") |
| List changes | When a list's entries change, every site that chose it follows |
| Deleting a list | A list a site chose cannot be deleted: "The IP list is used by …" names the site |

## Geo access

Turn on "Enabled" on the "Geo access" card, choose the "Mode", fill in the lists (countries, subdivisions and ASNs separated by commas or spaces, path prefixes one per line) and click "Save".

| Field | Values | Default |
| --- | --- | --- |
| Mode | "Deny listed": clients matching the lists get 403; "Allow listed only": clients not matching them get 403 | Deny listed |
| Countries (ISO codes) | ISO 3166-1 alpha-2 codes (stored uppercase), at most 256 | Empty |
| Subdivisions | `country-subdivision`, the subdivision as `ip.geoip.subdivision` reads it (the City MMDB code, else its English name, ≤ 64 bytes), e.g. `US-CA`; compared ASCII case-insensitively; at most 256 | Empty |
| ASNs | 1–4294967295, at most 256 | Empty |
| Path prefixes | One per line, at most 32; ASCII case ignored (`/ADMIN/` is under `/admin/`); empty: every path | Empty |
| Excluded path prefixes | Paths starting with one of them are not checked, at most 32; compared byte for byte | Empty |

While on, at least one country, subdivision or ASN is required.

| Item | Behavior |
| --- | --- |
| Match | The country is listed, `country-subdivision` is listed, or the ASN is listed |
| No record | An address the GeoIP data does not know (no country, ASN 0) matches nothing: "Allow listed only" answers 403 |
| Denied | 403 with the site's 403 error page, `X-Edgeweir-Error: geo-denied` |
| GeoIP unavailable | 503 (`X-Edgeweir-Error: policy-unavailable`), as for rules; only requests in scope look GeoIP up |
| Saving | Enabling geo access requires data for the selected fields on every active cluster node. Missing data returns `NODE_CAPABILITY_REQUIRED`. You can still clear unsupported conditions or turn geo access off |
| Data | The node's local GeoIP data, see [GeoIP databases](rules.en.md#configure-geoip-databases); subdivisions need a City MMDB |

## CORS

Turn on "Enabled" on the "CORS" card, fill in "Allowed origins" and the rest, and click "Save".

| Field | Values | Default |
| --- | --- | --- |
| Allowed origins | `https://a.com`, `https://a.com:8443`, `https://*.a.com` (one label below) or `*` alone, one per line, at most 100; saved with lowercase scheme and host and without the default port | Empty (at least one while on) |
| Allow credentials | Responses carry `Access-Control-Allow-Credentials: true`; origins cannot be `*` ("With credentials, origins cannot be *") | Off |
| Allowed methods | 1–16, separated by commas or spaces, sent in this order | GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS |
| Allowed request headers | "List" ("Header names", at most 64, separated by commas or spaces), or "Echo the preflight's headers" (the preflight's `Access-Control-Request-Headers`) | List, empty |
| Exposed headers | At most 64 | Empty |
| Max-Age (s) | 0–86400 | 600 |
| Preflights go to the origin | Preflights go to the origin as usual instead of being answered at the edge; for an allowed origin its answer gets the full preflight headers too (methods, request headers, Max-Age and `Vary`), unless the origin's CORS headers are kept and it sent `Access-Control-Allow-Origin` | Off |
| Keep the origin's CORS headers | When the origin's response has `Access-Control-Allow-Origin`, no `Access-Control-*` header is changed | Off |
| Path prefixes | At most 32; compared byte for byte (case matters); empty: every path | Empty |

| Item | Behavior |
| --- | --- |
| Origin match | The request's `Origin`, normalized (lowercase, no default port), against the list; `*.a.com` matches one label below `a.com` only; `null` and origins that cannot be parsed match nothing but `*` |
| `Access-Control-Allow-Origin` | `*` when the list has `*` and credentials are off, else the request's `Origin` |
| Preflights | `OPTIONS` with `Origin` and `Access-Control-Request-Method`: for an allowed origin the node answers 204 itself with `Access-Control-Allow-Origin` (and credentials), `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`, `Access-Control-Max-Age`, `Vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers` and `Cache-Control: no-store`, without asking the origin; other origins get 403 (`X-Edgeweir-Error: cors-origin-denied`). Addresses on the site's allow lists are checked too |
| Other responses | Cache hits, origin responses and responses the node makes (error pages, redirects): the origin's `Access-Control-*` headers are removed by default; a request with an allowed `Origin` gets `Access-Control-Allow-Origin` (and credentials) and `Access-Control-Expose-Headers` |
| `Vary` | Responses in scope always get `Origin` in `Vary` (unless it has `Origin` or `*` already), also for requests without `Origin`; cached objects are not split by `Origin` |
| Ambiguous paths | A request whose raw path is ambiguous (see [Scope and selection](#scope-and-selection)) is outside the CORS scope: preflights are not answered at the edge and every `Access-Control-*` header of the response is removed |
| Rules | Response header rules run after CORS and may change these headers |

## Hotlink protection

Turn on "Enabled" on the "Hotlink protection" card, adjust the sources and scope, and click "Save".

| Field | Values | Default |
| --- | --- | --- |
| Allow no referer | Requests without `Referer` (and without `Origin` when it is checked) pass | On |
| Allow the site's domains | A `Referer` whose host this site serves (exact, wildcard, suffix and pattern domains) passes | On |
| Allowed sources | `a.com` (exact), `*.a.com` (one label below), `.a.com` (any depth below, not `a.com`) or `*` alone (any host), one per line, at most 200 | Empty |
| Denied sources | The same forms, at most 200; a match is refused, before allowed sources and the site's domains | Empty |
| Check Origin too | A request's `Origin` is checked the same way | Off |
| Extensions | At most 64, separated by commas or spaces | Common image, audio, video and download types (jpg, png, webp, mp4, m3u8, zip, apk, pdf and others, 49) |
| Path prefixes | At most 32; ASCII case ignored | Empty |
| Excluded path prefixes | At most 32; compared byte for byte | Empty |
| Action | "Answer 403" (error page) or "302 redirect" to "Redirect to" (a site path or an `http(s)` URL, at most 2048 characters; a site path without `//`, `.` or `..` segments, `;` and `%`) | Answer 403 |

| Item | Behavior |
| --- | --- |
| Scope | Every request when extensions and path prefixes are both empty; else an extension in the list or a path under a prefix; minus the excluded prefixes |
| Parsing | Only `http://` and `https://` URLs: their host (lowercase, without user, port and a trailing `.`); a `Referer` that cannot be parsed (`android-app://…`, `Origin: null`) is not allowed, even with "Allow no referer" on |
| Decision | Every value present must be allowed: denied sources first, then the site's domains and the allowed sources |
| Refused | 403, `X-Edgeweir-Error: hotlink-denied`; or a 302 with `Cache-Control: no-store` and the same `X-Edgeweir-Error` |
| Redirect target | A request for a target that is a site path is not checked itself; a full URL of this site in scope would redirect in a loop: exclude its path. Nodes cannot exempt a site path with `//`, a dot segment, `;` or a percent-escape (the redirect would loop): such targets cannot be saved, and one saved earlier answers 403 instead |
| Limits | Visitors and browsers can drop `Referer` (e.g. `Referrer-Policy: no-referrer`); turn "Allow no referer" off to refuse them |

## User agents

Click "Add rule" on the "User agents" card, fill in "Pattern" and choose the "Action" ("Allow" or "Deny"), reorder with "Move up" and "Move down", and click "Save". Without rules nothing is checked.

| Field | Values |
| --- | --- |
| Pattern | Like the rule operator `wildcard`: the whole value, `*` any bytes (at most 8), `\*` and `\\` literals, any other `\` invalid; ASCII case-insensitive; at most 512 printable ASCII characters; an empty pattern (listed as "(no user agent)") matches an empty or missing User-Agent |
| Rules | At most 200, in their order |
| Path prefixes, excluded path prefixes | At most 32 each; path prefixes ignore ASCII case, excluded ones are compared byte for byte |

| Item | Behavior |
| --- | --- |
| Decision | A matching "Allow" entry lets the request through without looking at "Deny" entries; else a matching "Deny" entry answers 403 (`X-Edgeweir-Error: ua-denied`) |
| Substrings | Write `*word*`, e.g. `*curl*` |
| Only listed user agents | Add a "Deny" entry `*` |
| Several User-Agent headers | Matched joined with `, `, like `http.user_agent` |

## WebSocket origins and idle timeout

On the "WebSocket" card choose "Any origin" or "Listed origins only" under "Origins" and fill in "Allowed origins", adjust "Idle timeout (s)" and click "Save". The site's WebSocket switch is on the Origins tab, see [WebSocket](origins-and-cache.en.md#websocket).

| Field | Values | Default |
| --- | --- | --- |
| Origins | Any origin, or a list (the CORS forms without `*` alone, one per line, at most 100, at least one) | Any origin |
| Idle timeout (s) | 60–86400 | 3600 |

| Item | Behavior |
| --- | --- |
| Refused | An upgrade without `Origin`, with an `Origin` that cannot be parsed or is not listed gets 403 (`X-Edgeweir-Error: websocket-origin-denied`); site allow lists do not skip it |
| Idle timeout | An upgraded connection closes after being idle this long; config rules' origin send and read timeouts still win |

## Security headers

Turn on what is needed on the "Security headers" card and click "Save".

| Field | Response header |
| --- | --- |
| X-Content-Type-Options: nosniff | `X-Content-Type-Options: nosniff` |
| X-Frame-Options | Not set / `DENY` / `SAMEORIGIN` |
| Referrer-Policy | Not set, or `no-referrer`, `no-referrer-when-downgrade`, `origin`, `origin-when-cross-origin`, `same-origin`, `strict-origin`, `strict-origin-when-cross-origin`, `unsafe-url` |
| Permissions-Policy | The value (at most 1024 printable ASCII characters, spaces included); empty: not set |
| Hide Server | Removes the `Server` header |
| Remove X-Powered-By | Removes the origin's `X-Powered-By` |

The headers replace the origin's headers of the same name on cache hits, origin responses and responses the node makes. Rules of the response-transform phase run afterwards: a rule that sets or removes one of these headers wins.

## Encoded path exceptions

When the origin reads `%2F` or `;` path parameters as they are (object storage keys, matrix parameter APIs, Java's `;jsessionid=`), such requests are ambiguous by default: inside every authentication and access control scope, no excluded prefix applies, not cached. On the "Encoded path exceptions" card click "Add prefix", fill in "Raw path prefix", turn on "Allow %2F" and / or "Allow ; parameters", and click "Save".

| Field | Meaning |
| --- | --- |
| Raw path prefix | Compared bytewise with the raw path the visitor sent (case-sensitive, nothing decoded); starts with `/`, at most 256 bytes of printable ASCII, without `%`, `;`, `\`, `#`, `?`, spaces, `//` or `.` and `..` segments; `/` covers the whole site. At most 32, no prefix twice |
| Allow %2F | Encoded slashes (either case) no longer make the path ambiguous; on for a new row |
| Allow ; parameters | `;` parameters in path segments no longer make the path ambiguous |

Each row needs at least one of them on.

| Behaviour | Meaning |
| --- | --- |
| Still ambiguous | With `%2F` read as `/` and every segment's parameters from `;` on removed, a path with any other marker stays ambiguous: `..%2F`, `..;`, `%2E`, `%25` (double encoding), `%5C`, `%3B`, `\`, `#`, `.` and `..` segments, a leading `//` |
| Scopes | Compared in every way the origin may read the path: decoded, with `%2F` kept inside its segment, and either without `;` parameters. Scopes that add a check (authentication rules, geo, hotlink, user agents) apply when any reading is in them; excluded and exception prefixes, maintenance's allowed paths, WAF exclusions and CORS only when every reading is |
| Authentication rules | Readings that select different authentication rules get 400 (`auth-path-ambiguous`); otherwise the selected rule checks the request. For example `/admin;x/secret` is inside an `/admin/` rule through the reading without parameters |
| Cache | Cached by the cache rules; a path with `%2F` gets a cache key that keeps it (apart from `/`), while cache rules and purges still match the decoded path, so purging `/a/b` also purges `/a%2Fb` |
| `//` inside | Excluded prefixes still do not apply |

An exception only relaxes the characters it turns on under its prefix: outside the prefix, or for characters left off, paths stay ambiguous.

## IP check

| Entry | Site |
| --- | --- |
| **Sites → (site) → Access control**, the "IP check" card | That site |
| **Access control → IP lists & bans**, "IP check" at the top right | "Site" optional, "No site" by default |

Fill in "IP address" and click "Check".

| Result | Content |
| --- | --- |
| Outcome (with a site) | The first step in the order above that decides: "Banned on every site", "Banned on this site", "Blocked by a block list", "Blocked by a site block list", "Allowed" (an exemption by a global or site allow list, marked "Allow list" or "Site allow lists") or "No list or ban applies" (geo, hotlink and the rest still apply). Addresses on a global allow list and trusted proxies are never reported as banned |
| Matching lists | Every IP list holding the address, the matching entries, the list's kind, and whether it is one of the site's block or allow lists ("Site block", "Site allow") |
| Active bans | Active bans covering the address (with a site: global bans and that site's) |
| Clusters | Each cluster's client address mode ("Direct", "PROXY protocol", "Trusted proxy header"; with a site: its cluster's), and whether the address is a "Trusted proxy" (trusted proxy header mode) or a "Node address" |

An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is checked as the IPv4 address, like nodes do; anything but an IP address answers "Invalid IP address". The console has no GeoIP database, so the IP check does not evaluate geo access ("GeoIP is not checked").

## Failure counts and error codes

Requests authentication refused (400, 401, 403, 429, 503 and the 3xx forward authentication passes on, a browser's first request without credentials included) are counted per site and minute; the "Authentication failures" card of the site's Attacks tab shows the count over the chosen range (`GET /sites/{id}/auth-rules/failures`). Requests let through (also when the service fails) and Force HTTPS redirects are not counted. While an active node of the cluster lacks `access-auth-v1` the card shows "Some nodes in the cluster do not report authentication failures".

Access log lines record the block reason "Access authentication" with the rule ID (`auth-unavailable` excepted).

| `X-Edgeweir-Error` | Status | Cause |
| --- | --- | --- |
| `auth-required` | 401 | Basic: no or wrong credentials |
| `auth-denied` | 403 (forward authentication also 401 or 3xx) | A missing or wrong signature; forward authentication refused |
| `auth-expired` | 403 | An expired signature or a timestamp ahead |
| `auth-rate-limited` | 429 | Basic verification limit |
| `auth-path-ambiguous` | 400 | An ambiguous raw path on a Host with more than one authentication rule, or whose one rule is forward authentication; or the readings of a path under an encoded path exception select different rules |
| `auth-unavailable` | 503 | The authentication service is unavailable |

Access control refusals do not count as authentication failures:

| `X-Edgeweir-Error` | Status | Cause | Block reason in access logs |
| --- | --- | --- | --- |
| `ip-blocked` | 403 | A site block list | Block list |
| `geo-denied` | 403 | Geo access | Region restriction |
| `cors-origin-denied` | 403 | A CORS preflight from an origin not allowed | CORS origin |
| `hotlink-denied` | 403 or 302 | Hotlink protection | Hotlink protection |
| `ua-denied` | 403 | User agents | User-Agent list |
| `websocket-origin-denied` | 403 | WebSocket origins | WebSocket origin |

## Security and audit

| Item | Behavior |
| --- | --- |
| Storage | Password hashes and signing keys are envelope-encrypted with `EDGEWEIR_MASTER_KEY` (bound to their rule) and sealed again when the master key rotates |
| Delivery | Only to nodes of the site's cluster, over the mTLS node channel; nodes keep them in their state directory (`credentials.json`, 0600); configuration revisions carry references only |
| Never in | Configuration revisions, snapshots, audit entries, logs and API answers |
| Audit | `site.auth_update` (Access authentication updated): each rule's ID, kind and state before and after, and after the change its number of users or keys and whether its secret changed (no user names or credentials); `site.auth_identity_forget` (Identity headers let through): the header names; `site.auth_sign_url` (Signed URL generated); `site.access_control_update` (Access control updated): which parts changed with their switches and entry counts before and after (not the sources, patterns or other list contents) |
| Revision reasons | "Access authentication of {site} updated", "Access control of {site} updated" |

## Node requirements

| Item | Requirement |
| --- | --- |
| Authentication rules | Node capability `access-auth-v1` (while a rule is enabled); while an active node of the cluster lacks it the UI cannot add a site's first rule, publishes by service accounts and background jobs answer `NODE_CAPABILITY_REQUIRED`, and nodes without it keep their last-known-good configuration |
| Hot updates | Rules, users and keys are hot-updated; upgrading a node to a version with the capability adds one shared dictionary and one internal location to its nginx configuration (one structural reload that keeps open connections) |
| Identity headers | Removing those of disabled and deleted rules needs nodes 1.1.0 or later |
| Access control | Node capability `access-control-v1` (any part on or a site list chosen); geo access with countries or subdivisions also needs `geoip-city-v1`, with subdivisions the console also checks `geoip-subdivision-v1`, with ASNs `geoip-asn-v1`. While an active node of the cluster lacks it the cards show "Some nodes in the cluster do not support it" and parts that are off cannot be turned on; publishes by service accounts and background jobs answer `NODE_CAPABILITY_REQUIRED`. A site with no part on and no site list chosen carries no access control in its configuration |
| Access control updates | Every setting is hot-updated without an nginx reload; upgrading a node to a version with the capability raises the timeouts of the edge layer's hop to the origin layer to 86400 seconds for longer WebSocket idle timeouts (one structural reload that keeps open connections) |
| Encoded path exceptions | Node capability `encoded-path-exemptions-v1`; never holds a publish: nodes without it keep treating such paths as ambiguous. While an active node of the cluster lacks it the card shows "Some nodes in the cluster do not support it" and a site without exceptions cannot add any |

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/sites/{id}/auth-rules` | The rules (no password hashes or keys) and `formerIdentityHeaders` |
| PUT | `/sites/{id}/auth-rules` | Replaces them; rules with an `id` keep their passwords and keys, see [API](../reference/api.en.md) |
| POST | `/sites/{id}/auth-rules/forget-identity-headers` | Stops removing the former identity headers in `names` |
| POST | `/sites/{id}/auth-rules/{ruleId}/sign` | Signs a URL (`url`, `validitySeconds`) |
| GET | `/sites/{id}/auth-rules/failures` | Refused requests (`range`, `24h` by default) and the nodes that do not count them |
| GET | `/sites/{id}/access-control` | Every access control setting |
| PATCH | `/sites/{id}/access-control` | Changes the parts in the request only (`siteLists`, `hotlink`, `userAgents`, `cors`, `geo`, `websocket`, `securityHeaders`, `encodedPaths`), see [API](../reference/api.en.md) |
| GET | `/ip-check?ip=…&siteId=…` | The IP check |

Changes may carry `expectedUpdatedAt` and are refused when the settings changed since they were read. Read-only AccessKeys and the demo account can call the `GET` ones only; service accounts none of them (`SERVICE_ACCOUNT_FORBIDDEN`).

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Every request is 401 / 403 | The rule's secret did not reach the node (node log `access authentication rule … unavailable; its requests are refused`) or the scope is too wide | Check that the node is online and recent enough; narrow the scope or reorder the rules |
| A correct signature gets 403 `auth-expired` | The clocks of the node and the signer differ, or the timestamp is in milliseconds | Sync the clocks, use seconds; allow more clock skew |
| A correct signature gets 403 `auth-denied` | The signed path differs from the one visitors request (an unencoded non-ASCII path, or other percent-encoding case); wrong parameter names | Sign the percent-encoded path visitors send; check the parameter names |
| The browser does not ask for credentials | Another authentication rule matched first, or the request is outside the Basic rule's scope | Check the rules' order and scopes |
| Forward authentication always answers 503 | The URL is a private address outside the origin allow list, DNS fails or the service times out | Add the network to the origin allow list in the system settings; check the URL and the timeout |
| Asked to sign in again after signing in | A 401 answer is cached | Cache answers for less time, or not at all |
| 400 `auth-path-ambiguous` | The raw path holds an encoded `/`, a `;` or another marker | Add an [encoded path exception](#encoded-path-exceptions) when the origin reads such paths as they are |
| "A list cannot be both a site block and allow list: …" | The same list on both sides | Remove it from one side |
| "With credentials, origins cannot be *" | CORS allows credentials and lists `*` | List the origins, or turn credentials off |
| The browser reports a CORS error; no `Access-Control-Allow-Origin` | The request's `Origin` is not allowed (`*.a.com` matches neither `a.com` nor deeper names) or the path is out of scope | Add the origin or adjust the path prefixes |
| Images on the site's own pages get 403 `hotlink-denied` | The page's host is neither served by this site nor allowed, or the page sends `Referrer-Policy: no-referrer` while "Allow no referer" is off | Allow the page's domain; turn "Allow no referer" on |
| Every request 503 `policy-unavailable` | Geo access is on and the node's GeoIP is unavailable | Check the node's GeoIP setup, see [GeoIP databases](rules.en.md#configure-geoip-databases) |
| WebSocket connections get 403 `websocket-origin-denied` | The origin is not listed, or the client sends no `Origin` | Add the origin; have non-browser clients send an allowed `Origin` |
| A security header is missing or different | A response-transform rule changed or removed it | Check the site's and the global rules |
