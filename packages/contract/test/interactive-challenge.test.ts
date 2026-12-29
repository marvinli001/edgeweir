import { describe, expect, it } from "vitest";
import {
  builtinChallenge,
  PROTECTION_SETTINGS_DEFAULTS,
  protectionSettingsInput,
  siteProtectionUpdateInput,
} from "../src/protection";

const id = "0a123456-1111-4111-8111-123456789abc";
const interactive = { provider: "builtin", kind: "slider", alternative: "image" };

describe("interactive challenge contract", () => {
  it("accepts the old image and local level-four choices", () => {
    expect(siteProtectionUpdateInput.parse({ id, interactiveProvider: "builtin" })).toEqual({
      id,
      interactiveProvider: "builtin",
    });
    for (const kind of ["slider", "click", "rotate"])
      expect(builtinChallenge.parse({ ...interactive, kind })).toEqual({ ...interactive, kind });
    expect(builtinChallenge.parse({ provider: "builtin", kind: "image" }).kind).toBe("image");
  });
  it.each([
    { kind: "video" },
    { kind: "image" },
    { provider: "turnstile" },
    { alternative: "pow" },
    { alternative: "js" },
    { alternative: "slider" },
    { url: "https://example.test/puzzle" },
    { answer: 12 },
    { secret: "not-used" },
  ])("refuses invalid settings %j", (extra) => {
    const invalid = { ...interactive, ...extra };
    expect(siteProtectionUpdateInput.safeParse({ id, interactive: invalid }).success).toBe(false);
    expect(
      protectionSettingsInput.safeParse({ ...PROTECTION_SETTINGS_DEFAULTS, interactive: invalid })
        .success,
    ).toBe(false);
  });
  it("rejects conflicting providers", () => {
    for (const other of [
      { interactiveProvider: "global" },
      { interactiveProvider: "builtin" },
      { provider: { kind: "builtin" } },
    ])
      expect(siteProtectionUpdateInput.safeParse({ id, interactive, ...other }).success).toBe(
        false,
      );
    expect(
      protectionSettingsInput.safeParse({
        ...PROTECTION_SETTINGS_DEFAULTS,
        interactive,
        provider: { kind: "builtin" },
      }).success,
    ).toBe(false);
    expect(
      siteProtectionUpdateInput.safeParse({
        id,
        provider: { kind: "turnstile", siteKey: "demo", interactive },
      }).success,
    ).toBe(false);
  });
});
