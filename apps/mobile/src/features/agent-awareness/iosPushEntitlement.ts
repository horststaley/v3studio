/** Only iPhone and iPad builds hold the push entitlement, and a Personal Team can't sign it. */
export function buildHasIosPush(
  platform: string,
  extra: { readonly iosPersonalTeamBuild?: unknown } | undefined,
) {
  return platform === "ios" && extra?.iosPersonalTeamBuild !== true;
}
