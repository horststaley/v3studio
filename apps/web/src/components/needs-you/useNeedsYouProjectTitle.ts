import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";

import { environmentProjects } from "../../state/projects";

/** The name of the project `item` is for; null when it's for none, or none this app knows. */
export function useNeedsYouProjectTitle(
  item: Pick<NeedsYouItem, "projectId" | "projectEnvironmentId">,
): string | null {
  const index = useAtomValue(
    environmentProjects.environmentProjectIndexAtom(item.projectEnvironmentId),
  );
  return item.projectId === null ? null : (index.get(item.projectId)?.title ?? null);
}
