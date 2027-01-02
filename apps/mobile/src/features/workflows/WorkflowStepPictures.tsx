import {
  type WorkflowPictureMark,
  type WorkflowPicturedStep,
  workflowPictureMark,
  workflowPictureRows,
  workflowShortCommit,
} from "@t3tools/client-runtime/workflows";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowStepPicture } from "@t3tools/contracts/workflow";
import { Image as ExpoImage } from "expo-image";
import { T, Var, useGT } from "gt-react-native";
import { useRef } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useAssetUrl, useRefreshAssetUrl } from "../../state/assets";

/**
 * The pictures a step's agent took in its box, each with what the server recorded: who took it,
 * the commit its checkout started at and when. Then one line on any refused.
 */
export function WorkflowStepPictures(props: {
  readonly beat: Pick<WorkflowPicturedStep, "name" | "pictures" | "picturesRefused">;
  readonly environmentId: EnvironmentId;
  /** The commit a question asks about: a picture taken at another is marked. */
  readonly at?: string | null | undefined;
}) {
  const { pictures, picturesRefused } = props.beat;
  if (pictures.length === 0 && picturesRefused === null) return null;
  return (
    <View className="gap-3 pt-1">
      {workflowPictureRows(pictures).map((row) => (
        <View key={row[0].attachmentId} className="flex-row gap-2">
          {row.map((picture) => (
            <View key={picture.attachmentId} className="min-w-0 flex-1">
              <StepPicture
                picture={picture}
                environmentId={props.environmentId}
                mark={
                  props.at === undefined
                    ? null
                    : workflowPictureMark(picture, props.beat.name, props.at)
                }
              />
            </View>
          ))}
        </View>
      ))}
      {picturesRefused === null ? null : (
        <Text className="text-xs text-foreground-muted">{picturesRefused}</Text>
      )}
    </View>
  );
}

/**
 * The run's pictures on a question, newest step first, each marked against the commit `at` it
 * asks about. Nothing until the run's steps are read.
 */
export function WorkflowQuestionPictures(props: {
  readonly pictured: ReadonlyArray<WorkflowPicturedStep> | null;
  readonly environmentId: EnvironmentId;
  readonly at: string | null;
}) {
  const { pictured } = props;
  if (pictured === null) return null;
  return (
    <View className="gap-2 border-t border-border pt-2">
      <Text className="text-xs text-foreground-muted">
        {pictured.length === 0 ? (
          <T>No step of this run took a picture.</T>
        ) : (
          <T>The run's pictures</T>
        )}
      </Text>
      {pictured.map((beat) => (
        <View key={beat.name} className="gap-1">
          <Text className="font-t3-medium text-xs text-foreground">{beat.label}</Text>
          <WorkflowStepPictures beat={beat} environmentId={props.environmentId} at={props.at} />
        </View>
      ))}
    </View>
  );
}

function StepPicture(props: {
  readonly picture: WorkflowStepPicture;
  readonly environmentId: EnvironmentId;
  readonly mark: WorkflowPictureMark | null;
}) {
  const gt = useGT();
  const { picture } = props;
  const resource: AssetResource = {
    _tag: "attachment",
    attachmentId: picture.attachmentId,
    mimeType: "image/png",
  };
  const uri = useAssetUrl(props.environmentId, resource);
  const refresh = useRefreshAssetUrl(props.environmentId, resource);
  const retried = useRef(false);
  // A tall page shows its top, as wide as the card; the whole picture opens on a tap.
  const aspectRatio = Math.max(picture.width / picture.height, 9 / 16);
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={gt`Open ${{ name: picture.caption }}`}
        disabled={uri === null}
        onPress={() => {
          if (uri !== null) void tryOpenExternalUrl(uri);
        }}
        className="overflow-hidden rounded-lg border border-border bg-muted"
        style={{ aspectRatio }}
      >
        {uri === null ? null : (
          <ExpoImage
            source={assetImageSource(props.environmentId, resource, uri)}
            cachePolicy="memory-disk"
            style={{ width: "100%", height: "100%" }}
            contentFit="cover"
            contentPosition="top"
            onLoad={() => {
              retried.current = false;
            }}
            onError={() => {
              if (retried.current) return;
              retried.current = true;
              void refresh();
            }}
          />
        )}
      </Pressable>
      <Text className="text-sm text-foreground">{picture.caption}</Text>
      <Text className="text-xs text-foreground-muted">
        {picture.commit === null ? (
          <T>
            <Var>{picture.view}</Var> · taken by the <Var>{picture.role}</Var>,{" "}
            <Var>
              <RelativeTime timestamp={picture.takenAt} />
            </Var>
          </T>
        ) : (
          <T>
            <Var>{picture.view}</Var> · taken by the <Var>{picture.role}</Var> at{" "}
            <Var>{workflowShortCommit(picture.commit)}</Var>,{" "}
            <Var>
              <RelativeTime timestamp={picture.takenAt} />
            </Var>
          </T>
        )}
      </Text>
      <PictureMarkLine mark={props.mark} />
    </View>
  );
}

/** What a question says of a picture not taken at the commit it asks about. */
function PictureMarkLine({ mark }: { readonly mark: WorkflowPictureMark | null }) {
  if (mark === null) return null;
  // A builder's picture is told by its step, which is no warning; another commit's is.
  if (mark.kind === "built" || mark.kind === "fixing") {
    return (
      <Text className="text-xs text-foreground-muted">
        {mark.kind === "built" ? (
          <T>Taken while it was being built</T>
        ) : (
          <T>
            Taken while round <Var>{mark.round}</Var>'s points were being fixed
          </T>
        )}
      </Text>
    );
  }
  return (
    <Text className="font-t3-medium text-xs text-warning-foreground">
      {mark.kind === "unknown" ? (
        <T>Taken at an unknown commit</T>
      ) : (
        <T>
          Taken at an older commit, <Var>{workflowShortCommit(mark.commit)}</Var>
        </T>
      )}
    </Text>
  );
}
