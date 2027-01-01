import { describe, expect, it } from "vitest";
import { matchStreamPolicy, streamPolicies } from "../src/index";

const sse = {
  host: "chat.test",
  pathPrefix: "/events",
  methods: ["GET"],
  requestBuffering: true,
  responseBuffering: false,
  bypassCache: true,
  idleTimeoutSeconds: 120,
};
describe("stream policy scopes", () => {
  it("matches exact then longest prefix on a segment boundary, subject to method and host", () => {
    const { pathPrefix, ...base } = sse;
    const rows = streamPolicies.parse([
      sse,
      { ...base, pathPrefix: "/events/live" },
      { ...base, path: "/events/live" },
      { ...base, pathPrefix, methods: ["POST"] },
    ]);
    const match = (path: string, method: "GET" | "POST" = "GET", host = "chat.test") =>
      matchStreamPolicy(rows, { host, method, path });
    expect(match("/events/live")).toBe(2);
    expect(match("/events/live/1")).toBe(1);
    expect(match("/events/live/1", "POST")).toBe(3);
    expect(match("/events/live2")).toBe(0);
    expect(match("/eventstream")).toBeNull();
    expect(match("/events", "GET", "other.test")).toBeNull();
    const root = streamPolicies.parse([{ ...sse, pathPrefix: "/" }]);
    for (const path of ["/.edgeweir/health", "/.well-known/acme-challenge/token"])
      expect(matchStreamPolicy(root, { path, host: sse.host, method: "GET" })).toBeNull();
  });
  it("rejects ambiguous, internal or cacheable unbuffered requests", () => {
    for (const patch of [
      { pathPrefix: undefined },
      { path: "/" },
      { pathPrefix: "/api/" },
      { host: "*.test" },
      { methods: [] },
      { methods: ["GET", "GET"] },
      { methods: ["CONNECT"] },
      { bypassCache: false },
      { idleTimeoutSeconds: 14 },
      { idleTimeoutSeconds: 3601 },
      { extra: true },
      ...["/.edgeweir", "/.well-known/acme-challenge/x", "/../x", "/x%2fy", "/x?y", "//a"].map(
        (pathPrefix) => ({ pathPrefix }),
      ),
    ])
      expect(streamPolicies.safeParse([{ ...sse, ...patch }]).success).toBe(false);
    expect(
      streamPolicies.safeParse([sse, { ...sse, host: "CHAT.TEST", methods: ["GET", "POST"] }])
        .success,
    ).toBe(false);
    const entries = Array.from({ length: 33 }, (_, i) => ({ ...sse, pathPrefix: "/" + i }));
    expect(streamPolicies.safeParse(entries).success).toBe(false);
    expect(streamPolicies.parse(entries.slice(1))).toHaveLength(32);
    for (const idleTimeoutSeconds of [15, 3600])
      expect(
        streamPolicies.parse([
          { ...sse, idleTimeoutSeconds, responseBuffering: true, bypassCache: false },
        ]),
      ).toHaveLength(1);
  });
});
