import { BetaBanner } from "./BetaBanner.tsx";
import { RegionField, RetryField } from "./fields.tsx";
import { t } from "./i18n.ts";

export function SettingsPanel({ onSave }: { onSave: () => void }) {
  return (
    <section className="panel">
      <BetaBanner text="Beta: new settings layout" />
      <h2>{t("Deploy settings")}</h2>
      <RegionField />
      <RetryField defaultValue={3} />
      <button className="btn-primary" onClick={onSave}>
        {t("Apply")}
      </button>
    </section>
  );
}
