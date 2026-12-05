"use client";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { actionPriceLine, canAfford } from "../../lib/seo-lists";
import { researchErrorText, type PriceEstimate, type Tr } from "../../lib/seo-keywords";
import { KeyHelp } from "../rank-tracking/sample-key-help";
import { buttonClass, ErrorText } from "../ui";

type Result = { ok: true } | { ok: false; error: { code: string; message: string } };

/**
 * A paid button with its price before the click (SEO2). The price line is the number the click is capped at: `run` receives it
 * as maxChargeUsd. Disabled, with one plain line, when the credit is below the price. Needs the staff-only seoKeywordsCost messages.
 */
export function PriceAction({
  price,
  label,
  busyLabel,
  run,
  disabled,
  cachedKey,
}: {
  price: (PriceEstimate & { wouldExceed: boolean }) | null;
  label: string;
  busyLabel: string;
  run: (maxChargeUsd: number) => Promise<Result>;
  disabled?: boolean;
  /** Message key (in seoKeywordsCost) of the "free, stored result" line; the default says "you already did this". */
  cachedKey?: string;
}) {
  const tc = useTranslations("seoKeywordsCost");
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!price) return null;
  const affordable = price.byo || price.source !== "live" || price.cached || canAfford(price);

  async function click() {
    setPending(true);
    setError(null);
    const r = await run(price!.chargedUsd);
    setPending(false);
    if (!r.ok) return setError(researchErrorText(r.error, tc as unknown as Tr));
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={buttonClass} disabled={pending || disabled || !affordable || price.wouldExceed} onClick={click}>
          {pending ? busyLabel : label}
        </button>
        <div role="status" data-testid="price-line" aria-label={tc("price.label")} className="flex flex-col gap-1 text-sm">
          <strong className="text-foreground">{actionPriceLine(price, tc as unknown as Tr, cachedKey)}</strong>
          {price.source !== "live" && !price.cached && <KeyHelp />}
          {price.wouldExceed && <span className="font-semibold text-bad">{tc("action.exceed")}</span>}
        </div>
      </div>
      <ErrorText message={error} />
    </div>
  );
}
