import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { htmlRemoteContentUrl } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { assetEnvironment } from "../../state/assets";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * On request, asks the server that served `uri` to sign a URL letting the page load remote
 * content; only the server can grant this. `renew` supplies a fresh URL to try once when the
 * server refuses an expired one. The ask holds for one `document` and every URL it is served from.
 */
export function useHtmlRemoteContent(input: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly document: string;
  readonly uri: string | null;
  readonly renew?: (() => Promise<string | null>) | undefined;
}) {
  const gt = useGT();
  const run = useAtomCommand(assetEnvironment.htmlRemoteContentKey, { reportFailure: false });
  const permitted = useAtomValue(
    assetEnvironment.htmlRemoteContentKey.permissionAtom(input.environmentId ?? null),
  );
  // Once asked, each URL the page is served from (a retry or renewal mints a new one) is signed.
  const [wantedFor, setWantedFor] = useState<string | null>(null);
  // A renewal can replace the caller's `uri`, so the grant holds for the old URL and the new one.
  const [granted, setGranted] = useState<{
    readonly document: string;
    readonly for: readonly string[];
    readonly src: string;
  } | null>(null);
  const { environmentId, document, uri } = input;
  const wanted = wantedFor === document;
  const current =
    granted !== null && granted.document === document && uri !== null && granted.for.includes(uri)
      ? granted.src
      : null;
  const request = useEffectEvent(async (environmentId: EnvironmentId, served: string) => {
    const signed = async (url: string) => {
      const result = await run({ environmentId, input: { url } });
      return result._tag === "Success" ? htmlRemoteContentUrl(url, result.value.key) : null;
    };
    const first = await signed(served);
    if (first !== null) return { for: [served], src: first };
    if (input.renew === undefined) return null;
    const fresh = await input.renew();
    const src = fresh === null ? null : await signed(fresh);
    return fresh === null || src === null ? null : { for: [served, fresh], src };
  });
  const refuse = useEffectEvent(() => {
    setWantedFor(null);
    Dialog.alert(
      gt`Could not load remote content`,
      gt`The server did not allow this page to load remote content. Try again later.`,
    );
  });
  const signedForUri = current !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the server's grant for the URL the page shows now, and drops a reply for a URL it no longer shows
  useEffect(() => {
    if (!wanted || !environmentId || uri === null || signedForUri) return;
    let cancelled = false;
    void request(environmentId, uri)
      .catch(() => null)
      .then((grant) => {
        if (cancelled) return;
        if (grant === null) refuse();
        else setGranted({ document, ...grant });
      });
    return () => {
      cancelled = true;
    };
  }, [wanted, environmentId, document, uri, signedForUri]);
  const servable = Boolean(environmentId) && permitted && uri !== null && /^https?:/i.test(uri);
  return {
    /** The URL to show: the signed one once the user asked, otherwise `uri`. */
    uri: current ?? uri,
    /** Whether the button belongs on screen: a page the server serves, not yet granted. */
    available: servable && current === null,
    loading: wanted && current === null,
    load: () => {
      if (servable) setWantedFor(document);
    },
  };
}
