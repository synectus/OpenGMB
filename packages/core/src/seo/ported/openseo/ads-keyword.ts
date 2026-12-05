// Ported from OpenSEO (https://github.com/every-app/open-seo) at 4fa42c879fd26657aec3472dcf44f08226816df3
// Source: src/server/lib/dataforseo/google-ads.ts (ADS_INVALID_KEYWORD_CHARS, isAdsKeyword)
// Copyright (c) 2026 Ben Senescu. MIT License; see THIRD_PARTY_NOTICES.md. Modified for OpenGMB.
// Modified for OpenGMB (2026-11-18, SEO4): also rejects the backslash and the horizontal bar U+2015, every code point above
// U+FFFF (DataForSEO: "all the 4-byte Unicode characters are not valid"; this covers flags and other non-pictograph astral characters)
// and the keycap combining mark U+20E3. Source of the list: https://dataforseo.com/help-center/using-symbols-in-keywords-when-setting-a-google-ads-task
// (read 2026-11-18): , ! @ % ^ ( ) = { } ; ~ ` < > ? \ | and the horizontal bar. The * is kept from the original.
// Google Ads fails the whole search_volume task when one keyword has one of these symbols or an emoji,
// is longer than 80 characters, or has more than 10 words.
const ADS_INVALID_KEYWORD_CHARS = /[!@%,*(){}<>|^~;=?`\\\u2015]|\u20E3|[\u{10000}-\u{10FFFF}]|\p{Extended_Pictographic}/u;
export function isAdsKeyword(keyword: string): boolean {
  return keyword.length <= 80 && keyword.split(/\s+/).length <= 10 && !ADS_INVALID_KEYWORD_CHARS.test(keyword);
}
