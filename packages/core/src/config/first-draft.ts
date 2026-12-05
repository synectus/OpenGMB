/**
 * The free first draft (ON2). Our own product choice.
 * maxReleasesPerDay: when the AI itself fails to give a clean text twice, the free draft is given back so the owner can click
 * again (we paid for those calls, it is not their draft). This many gives-back per organization per 24 hours bounds what a
 * misbehaving model, or someone clicking in a loop, can make the platform pay for. After that the claim stays and the owner
 * sees the normal "write it yourself" card.
 */
export const FIRST_DRAFT = { maxReleasesPerDay: 3 } as const;
