import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { NO_PROJECT_ID, type IssueDetail, type IssueRef } from "@t3tools/contracts/issue";
import { ChevronDownIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState } from "react";

import { useProjects } from "~/state/entities";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { ProjectFavicon } from "../ProjectFavicon";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

/** The project a V3 Studio ticket belongs to, and the menu that moves it to another. */
export function TicketProjectPicker({
  environmentId,
  reference,
  detail,
  allowed,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly detail: Pick<IssueDetail, "projectId" | "projectTitle">;
  readonly allowed: boolean;
}) {
  const gt = useGT();
  const [moving, setMoving] = useState(false);
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const projects = useProjects()
    .filter((project) => project.environmentId === environmentId)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const title = detail.projectId === NO_PROJECT_ID ? gt`No project` : detail.projectTitle;
  const moveTo = async (projectId: ProjectId) => {
    if (moving || projectId === detail.projectId) return;
    setMoving(true);
    const result = await update({ environmentId, input: { ...reference, moveTo: projectId } });
    setMoving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`The ticket could not be moved`,
        description: readableFailure(squashAtomCommandFailure(result), gt`The server refused it.`),
      });
      return;
    }
    refreshIssueLists(environmentId);
  };
  if (!allowed) return <span className="min-w-0 truncate">{title}</span>;
  return (
    <Menu>
      <MenuTrigger
        aria-label={gt`Project: ${{ project: title }}`}
        render={<Button size="xs" variant="ghost" className="min-w-0" disabled={moving} />}
      >
        <span className="min-w-0 truncate" dir={textDirection(title)}>
          {title}
        </span>
        <ChevronDownIcon aria-hidden className="size-3" />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup
          value={detail.projectId}
          onValueChange={(next: ProjectId) => void moveTo(next)}
        >
          {projects.map((project) => (
            <MenuRadioItem key={project.id} value={project.id} closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <ProjectFavicon project={project} className="size-4" />
                <span className="min-w-0 flex-1 truncate" dir={textDirection(project.title)}>
                  {project.title}
                </span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
