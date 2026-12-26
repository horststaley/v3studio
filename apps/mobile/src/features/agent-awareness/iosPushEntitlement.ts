/** A Personal Team can't sign the push entitlement, so its iPhone builds go without it. */
export function iosBuildHasPush(extra: { readonly iosPersonalTeamBuild?: unknown } | undefined) {
  return extra?.iosPersonalTeamBuild !== true;
}
