import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { ticketFileAsset } from "@t3tools/client-runtime/ticket-files";
import { SOURCE_CONTROL_MEDIA_ASSET } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import type { AssetUrlState } from "../../state/asset-url-state";

export interface PullRequestMediaLocation {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository?: string;
}

/** Keep the original resource identity so previewers can resolve and renew its capability. */
export function pullRequestMediaSource(url: string, location: PullRequestMediaLocation | null) {
  const own = ticketFileAsset(url);
  if (own && location) return { environmentId: location.environmentId, resource: own.resource };
  const fetchUrl = sourceControlClients.mediaUrl(url)?.fetchUrl;
  return location && fetchUrl
    ? {
        environmentId: location.environmentId,
        resource: {
          _tag: SOURCE_CONTROL_MEDIA_ASSET,
          cwd: location.cwd,
          url: fetchUrl,
          ...(location.repository ? { repository: location.repository } : {}),
        },
      }
    : { uri: url };
}

export function pullRequestImageSource(
  url: string,
  location: PullRequestMediaLocation | null,
): FilePreviewItem {
  const source = pullRequestMediaSource(url, location);
  return source.resource?._tag === SOURCE_CONTROL_MEDIA_ASSET && source.resource.url !== url
    ? { kind: "image", ...source, directUrl: url }
    : { kind: "image", ...source };
}

/**
 * A connected server that refuses to sign the URL cannot fetch that host (an older release, or a
 * host turned off), so load it directly as the web does: public media still shows.
 */
export function pullRequestMediaUri(
  url: string,
  proxied: boolean,
  asset: AssetUrlState,
): { readonly uri: string | null; readonly proxied: boolean; readonly unavailable: boolean } {
  const direct = asset._tag === "Failure" && asset.reason === "failed" && /^https?:/i.test(url);
  if (!proxied || direct) {
    return { uri: url, proxied: false, unavailable: false };
  }
  return {
    uri: asset._tag === "Success" ? asset.url : null,
    proxied: true,
    unavailable: asset._tag === "Failure",
  };
}
