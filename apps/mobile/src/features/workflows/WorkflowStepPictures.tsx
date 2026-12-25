import {
  type WorkflowBeat,
  workflowPicturedBeats,
  workflowShortCommit,
} from "@t3tools/client-runtime/workflows";
import type { AssetResource, EnvironmentId, WorkflowStepPicture } from "@t3tools/contracts";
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
  readonly beat: WorkflowBeat;
  readonly environmentId: EnvironmentId;
  /** The commit a question asks about: a picture taken at another is marked. */
  readonly at?: string | null | undefined;
}) {
  const { pictures, picturesRefused } = props.beat;
  if (pictures.length === 0 && picturesRefused === null) return null;
  return (
    <View className="gap-3 pt-1">
      {pictures.map((picture) => (
        <StepPicture
          key={picture.attachmentId}
          picture={picture}
          environmentId={props.environmentId}
          at={props.at}
        />
      ))}
      {picturesRefused === null ? null : (
        <Text className="text-xs text-foreground-muted">{picturesRefused}</Text>
      )}
    </View>
  );
}

/** The run's pictures on a question, newest step first, each marked when taken at another commit. */
export function WorkflowQuestionPictures(props: {
  readonly beats: ReadonlyArray<WorkflowBeat>;
  readonly environmentId: EnvironmentId;
  readonly at: string | null;
}) {
  const pictured = workflowPicturedBeats(props.beats);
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
  readonly at?: string | null | undefined;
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
      {props.at === undefined || picture.commit === props.at ? null : (
        <Text className="font-t3-medium text-xs text-warning-foreground">
          {picture.commit === null ? (
            <T>Taken at an unknown commit</T>
          ) : (
            <T>
              Taken at an older commit, <Var>{workflowShortCommit(picture.commit)}</Var>
            </T>
          )}
        </Text>
      )}
    </View>
  );
}
