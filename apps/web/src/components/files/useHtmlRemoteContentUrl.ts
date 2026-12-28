import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { htmlRemoteContentUrl } from "@t3tools/shared/htmlRender";
import { useEffect, useEffectEvent, useState } from "react";

import { assetEnvironment } from "~/state/assets";
import { useAtomCommand } from "~/state/use-atom-command";

export interface HtmlRemoteContentUrl {
  /** The page and document key the URL was signed for, so a caller never shows another page's. */
  readonly page: string;
  readonly documentKey: string;
  /** The served URL this grant answers, and the URL that loads it with remote content allowed. */
  readonly for: string;
  readonly src: string;
}

/**
 * While `wanted`, asks the environment that served an HTML page for the URL that lets the page
 * load remote content. A page knows its own URL, so only the server can grant this. A new served
 * URL (a renewal or a new revision) needs a new grant; the last one stays until it arrives.
 * The server refuses an expired URL, so `renew`, when given, supplies a fresh one to try once.
 */
export function useHtmlRemoteContentUrl(input: {
  readonly environmentId: EnvironmentId | undefined;
  readonly url: string | null;
  readonly wanted: boolean;
  readonly page: string;
  readonly documentKey: string;
  readonly onFailure: () => void;
  readonly renew?: (() => Promise<string | null>) | undefined;
}): HtmlRemoteContentUrl | null {
  const run = useAtomCommand(assetEnvironment.htmlRemoteContentKey, { reportFailure: false });
  const [granted, setGranted] = useState<HtmlRemoteContentUrl | null>(null);
  const current = granted !== null && granted.page === input.page ? granted : null;
  const { environmentId, url, wanted, page, documentKey } = input;
  const grantedFor = current?.for ?? null;
  const request = useEffectEvent(async (environmentId: EnvironmentId, url: string) => {
    const signed = async (served: string) => {
      const result = await run({ environmentId, input: { url: served } });
      return result._tag === "Success" ? htmlRemoteContentUrl(served, result.value.key) : null;
    };
    const granted = await signed(url);
    if (granted !== null || input.renew === undefined) return granted;
    const fresh = await input.renew();
    return fresh === null ? null : signed(fresh);
  });
  const fail = useEffectEvent(() => input.onFailure());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the server's grant for the URL the page shows now, and drops a reply for a URL it no longer shows
  useEffect(() => {
    if (!wanted || url === null || environmentId === undefined || grantedFor === url) return;
    let cancelled = false;
    void request(environmentId, url)
      .then((src) => {
        if (cancelled) return;
        if (src === null) return fail();
        setGranted({ page, documentKey, for: url, src });
      })
      .catch(() => {
        if (!cancelled) fail();
      });
    return () => {
      cancelled = true;
    };
  }, [wanted, url, environmentId, grantedFor, page, documentKey]);
  return wanted ? current : null;
}
