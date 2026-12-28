import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { NO_PROJECT_ID, type IssueDetail } from "@t3tools/contracts/issue";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useProjects } from "../../state/entities";
import { useProjectsInSidebarOrder } from "../home/projects-in-sidebar-order";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";

/** The project a V3 Studio ticket belongs to, and the menu that moves it to another. */
export function TicketProjectMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly detail: Pick<IssueDetail, "projectId" | "projectTitle">;
  readonly allowed: boolean;
  readonly onMove: (projectId: ProjectId) => void;
}) {
  const gt = useGT();
  const { detail } = props;
  const projects = useProjectsInSidebarOrder(
    useProjects().filter((project) => project.environmentId === props.environmentId),
  );
  const title = detail.projectId === NO_PROJECT_ID ? gt`No project` : detail.projectTitle;
  return (
    <View className="flex-row items-center gap-2">
      <Text className="text-xs text-foreground-muted">
        <T>Project</T>
      </Text>
      {props.allowed ? (
        <ListFilterMenu
          label={title}
          accessibilityLabel={gt`Project: ${{ project: title }}`}
          actions={projects.map((project) => ({
            id: project.id,
            title: project.title,
            state: project.id === detail.projectId ? ("on" as const) : ("off" as const),
          }))}
          onSelect={(id) => {
            if (id !== detail.projectId) props.onMove(ProjectId.make(id));
          }}
        />
      ) : (
        <Text className="min-w-0 shrink text-xs font-t3-medium" numberOfLines={1}>
          {title}
        </Text>
      )}
    </View>
  );
}
