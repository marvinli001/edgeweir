import { describe, expect, it } from "vitest";
import { emptySiteDraft, parseSiteDraft, serializeSiteDraft } from "../../src/web/lib/site-draft";

describe("site creation drafts", () => {
  it("restores incomplete input and the exact submission identity", () => {
    const draft = {
      ...emptySiteDraft(crypto.randomUUID()),
      domainsText: "one.test\n~^two[.]test$",
      address: "origin.test",
      port: "",
      cacheEnabled: false,
      cacheTtl: "0",
      requestId: crypto.randomUUID(),
    };
    expect(parseSiteDraft(serializeSiteDraft(draft))).toEqual(draft);
    expect(parseSiteDraft(JSON.stringify({ ...draft, requestId: "invalid" }))).toBeNull();
    expect(parseSiteDraft("{")).toBeNull();
  });
  it("does not persist URL credentials or query strings", () => {
    for (const field of ["address", "domainsText", "hostHeader"]) {
      expect(
        serializeSiteDraft({
          ...emptySiteDraft(),
          [field]: "https://user:password@host.test/?token=example",
        }),
      ).toBeNull();
    }
  });
});
