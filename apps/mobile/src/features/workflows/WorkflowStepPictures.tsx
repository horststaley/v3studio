import { type WorkflowBeat, workflowShortCommit } from "@t3tools/client-runtime/workflows";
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
        />
      ))}
      {picturesRefused === null ? null : (
        <Text className="text-xs text-foreground-muted">{picturesRefused}</Text>
      )}
    </View>
  );
}

function StepPicture(props: {
  readonly picture: WorkflowStepPicture;
  readonly environmentId: EnvironmentId;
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
    </View>
  );
}
