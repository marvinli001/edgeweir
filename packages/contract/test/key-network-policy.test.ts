import { describe, expect, it } from "vitest";
import { contract, networkPolicy } from "../src";

describe("key network policy", () => {
  it("canonicalizes hosts, network bits, mapped ranges and duplicates", () => {
    expect(
      networkPolicy.parse({
        mode: "allow",
        cidrs: [
          "192.0.2.1",
          "::ffff:c000:201",
          "::FFFF:192.0.2.7/120",
          "2001:0DB8::1",
          "2001:db8::12/64",
        ],
      }).cidrs,
    ).toEqual(["192.0.2.0/24", "192.0.2.1/32", "2001:db8::/64", "2001:db8::1/128"]);
    expect(
      networkPolicy.safeParse({ mode: "allow", cidrs: Array(64).fill("192.0.2.1") }).success,
    ).toBe(true);
  });
  it("rejects ambiguous or unbounded input on both key types", () => {
    const invalid = [
      "",
      "192.0.2.1/33",
      "192.0.2.1/01",
      "192.0.2.1/",
      "192.0.2.1:80",
      "[::1]:443",
      "012.0.0.1",
      "127.1",
      "::1/129",
      "fe80::1%en0",
      "example.org",
      "0.0.0.0/0",
      "::/0",
      "::ffff:192.0.2.1/96",
      "::ffff:192.0.2.1/80",
    ];
    for (const cidrs of [[], Array(65).fill("192.0.2.1"), ...invalid.map((v) => [v])]) {
      const policy = { mode: "allow", cidrs };
      expect(
        contract.accessKeys.create["~orpc"].inputSchema?.safeParse({
          name: "a",
          networkPolicy: policy,
        }).success,
      ).toBe(false);
      expect(
        contract.serviceAccounts.createKey["~orpc"].inputSchema?.safeParse({
          id: "82f43dda-4c2c-4932-91bb-d2647e1efd15",
          networkPolicy: policy,
        }).success,
      ).toBe(false);
    }
    for (const value of [
      { mode: "allow" },
      { mode: "any", cidrs: [] },
      { mode: "unrestricted", cidrs: ["::1"] },
      { mode: "unrestricted", cidrs: [], extra: 1 },
    ])
      expect(networkPolicy.safeParse(value).success).toBe(false);
  });
  it("requires a revision for a replacement and one unambiguous source for a new policy", () => {
    const policy = { mode: "unrestricted", cidrs: [] };
    const update = contract.accessKeys.update["~orpc"].inputSchema;
    expect(update?.safeParse({ id: "k", networkPolicy: policy }).success).toBe(false);
    expect(update?.safeParse({ id: "k", networkPolicy: policy, policyRevision: 0 }).success).toBe(
      true,
    );
    expect(
      contract.accessKeys.create["~orpc"].inputSchema?.safeParse({
        name: "a",
        networkPolicy: policy,
        inheritFromKeyId: "k",
      }).success,
    ).toBe(false);
  });
});
