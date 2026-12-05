/** The price shown, reserved and capped: provider cost plus markup, rounded UP to a whole cent. */
export function chargeShownUsd(providerUsd: number, markupPercent: number): number {
  return Math.ceil(Math.round(providerUsd * (1 + markupPercent / 100) * 1e4) / 100) / 100;
}
