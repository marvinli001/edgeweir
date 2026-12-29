import type { ChallengeKind } from "@edgeweir/contract";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import { FormSelect } from "@/components/form-select";
import { m } from "@/lib/i18n";
import { challengeKindOptions } from "@/lib/protection";

// The provider is shared by all level-four actions, including managed escalations.
export const ChallengeScope = React.createContext<{ global: boolean; edit?: () => void }>({
  global: false,
});

export function ChallengeSettingsButton() {
  const { global, edit } = React.useContext(ChallengeScope);
  const focusProvider = () => {
    const field = document.getElementById(
      global ? "global-provider-kind" : "protection-interactive-choice",
    );
    field?.scrollIntoView({ block: "center" });
    field?.focus({ preventScroll: true });
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="justify-self-start"
      onClick={edit ?? focusProvider}
    >
      {global ? m.challenge_builtin_global_settings() : m.challenge_builtin_site_settings()}
    </Button>
  );
}

export function ChallengeSelect({
  id,
  label,
  value,
  managed = false,
  disabled,
  testId,
  onChange,
}: {
  id: string;
  label: string;
  value: ChallengeKind;
  managed?: boolean;
  disabled?: boolean;
  testId?: string;
  onChange: (value: ChallengeKind) => void;
}) {
  return (
    <div className="grid min-w-0 gap-1">
      <FormSelect
        id={id}
        label={label}
        value={value}
        options={challengeKindOptions(managed)}
        testId={testId}
        disabled={disabled}
        onChange={onChange}
      />
      {value === "captcha" || value === "managed" ? <ChallengeSettingsButton /> : null}
    </div>
  );
}
