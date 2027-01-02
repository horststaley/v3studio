import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunSubject } from "@t3tools/contracts/workflow";

import { resolveScaledTextRole } from "../../lib/appearancePreferences";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { RemoteImagesBar, useRemoteImageMayLoad } from "../../native/remoteImageGate";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useNavigateToPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

/** The project whose pull requests and issues a workflow's links open in the app. */
export interface WorkflowProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** The project a run's subject names. Null for a run about nothing, or about no project. */
export function workflowSubjectProject(
  environmentId: EnvironmentId,
  subject: WorkflowRunSubject | undefined,
): WorkflowProject | null {
  const address = subject?.address as { readonly projectId?: unknown } | null | undefined;
  return typeof address?.projectId === "string"
    ? { environmentId, projectId: address.projectId as ProjectId }
    : null;
}

/** A workflow's or its agent's own words, formatted at a card's text size. */
export function WorkflowMarkdown(props: {
  readonly markdown: string;
  readonly project: WorkflowProject | null;
  /** On a question's card, whose lines need its border's color to show. */
  readonly tone?: "input";
  /** On a page about this text alone, at a message's size. */
  readonly size?: "message";
  /** In a sheet: a pull request or issue opened from it takes its place. */
  readonly replace?: boolean;
}) {
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const { appearance } = useAppearancePreferences();
  const theme = useUniwindTheme();
  const mayLoad = useRemoteImageMayLoad();
  const navigateToPullRequest = useNavigateToPullRequest({ replace: props.replace });
  const { fontSize, lineHeight } = resolveScaledTextRole(
    props.size === "message" ? "body" : "footnote",
    appearance.baseFontSize,
  );
  const title = resolveScaledTextRole("body", appearance.baseFontSize).fontSize;
  const line = theme["--color-warning-border"];
  return (
    <SelectableMarkdownText
      markdown={props.markdown}
      textStyle={{
        ...nativeTextStyle,
        fontSize,
        lineHeight,
        // From h1 to h6: none is larger than its card's title.
        headingFontSizes: [
          title,
          title,
          Math.round((fontSize + title) / 2),
          fontSize,
          fontSize,
          fontSize,
        ],
        ...(props.tone === "input" ? { dividerColor: line, quoteMarkerColor: line } : {}),
      }}
      localFileLinks={false}
      // What a question's Yes covers shows whole.
      wrapTextFences={props.tone === "input"}
      // A held-back picture shows as the bar that loads it, not as the empty box it would fill;
      // null leaves one that may load to the native view.
      serverFetchesImage={() => true}
      renderImage={({ href }) =>
        mayLoad(href) ? null : <RemoteImagesBar kind="images" hrefs={[href]} />
      }
      onLinkPress={(href) => void navigateToPullRequest(href, props.project)}
    />
  );
}
