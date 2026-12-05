"use client";
import { useTranslations } from "next-intl";

/** `helpKey` picks the help text (the community edition words some sets without billing or the client portal). */
export type ToolsetOption = { key: string; count: number; helpKey: string };

const check = "size-4 accent-primary";

/**
 * Tool set checkboxes (SEO3), shared by the consent screen, Connected apps and the new-token form. The set names and
 * counts come from the server page, so this client file imports nothing from core. Tool sets choose what a connection
 * lists; they are not permissions, and the text says so.
 */
export function ToolsetPicker({
  options,
  selected,
  onChange,
  legend,
  idPrefix,
}: {
  options: ToolsetOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  legend: string;
  idPrefix: string;
}) {
  const t = useTranslations("toolsets");
  const toggle = (key: string, on: boolean) => onChange(on ? [...selected, key] : selected.filter((k) => k !== key));
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1 text-sm font-semibold text-foreground">{legend}</legend>
      {options.map((o) => (
        <div key={o.key} className="flex items-start gap-2.5 text-sm">
          <input
            id={`${idPrefix}-${o.key}`}
            type="checkbox"
            checked={selected.includes(o.key)}
            onChange={(e) => toggle(o.key, e.target.checked)}
            aria-describedby={`${idPrefix}-${o.key}-help`}
            className={`${check} mt-0.5`}
          />
          <div>
            <label htmlFor={`${idPrefix}-${o.key}`} className="block cursor-pointer font-semibold">
              {t(`set.${o.key}`)} <span className="font-normal text-muted-foreground">({t("count", { count: o.count })})</span>
            </label>
            <span id={`${idPrefix}-${o.key}-help`} className="block text-muted-foreground">
              {t(`help.${o.helpKey}`)}
            </span>
          </div>
        </div>
      ))}
      <p className="text-[13px] text-muted-foreground">{t("coreNote")}</p>
      <p className="text-[13px] text-muted-foreground">{t("notPermissions")}</p>
      {selected.length === 0 ? (
        <p role="alert" className="text-[13px] text-bad">
          {t("none")}
        </p>
      ) : null}
    </fieldset>
  );
}
