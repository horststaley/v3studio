import { CLI_RELEASES_PAGE_URL } from "@t3tools/shared/cliRelease";
import { T } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { InlineButton } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/**
 * The fork ships an Android APK on its own GitHub releases, outside Google Play, and no iPhone
 * build. Upstream's App Store and Google Play listings install T3 Code's own app, so the row
 * doesn't link them.
 */
export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={
        <>
          <T>
            The Android app is an APK on this fork&apos;s releases page. There is no iPhone build;
            build it from source.
          </T>{" "}
          <InlineButton
            render={<a href={CLI_RELEASES_PAGE_URL} target="_blank" rel="noreferrer noopener" />}
          >
            <T>Releases</T>
            <ExternalLinkIcon aria-hidden className="size-3" />
          </InlineButton>
        </>
      }
    />
  );
}
