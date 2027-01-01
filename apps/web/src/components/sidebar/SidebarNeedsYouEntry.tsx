import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { InboxIcon } from "lucide-react";

import { needsYou } from "../../state/needsYou";
import { SidebarPageEntry } from "./SidebarPageEntry";

/** The way to everything that waits on the user, with how many things do. */
export function SidebarNeedsYouEntry() {
  const gt = useGT();
  const count = useAtomValue(needsYou.countAtom);
  return (
    <SidebarPageEntry
      to="/needs-you"
      icon={InboxIcon}
      aria-label={count === 0 ? undefined : gt`Needs you, ${{ count }} waiting`}
      trailing={
        count === 0 ? null : (
          <span className="shrink-0 rounded-full bg-warning/15 px-1.5 text-2xs leading-4.5 font-semibold text-warning-foreground tabular-nums">
            {count}
          </span>
        )
      }
    >
      <T context="the page listing everything waiting on the user">Needs you</T>
    </SidebarPageEntry>
  );
}
