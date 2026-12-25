import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { InboxIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { needsYou } from "../../state/needsYou";
import { useSidebarMobile } from "../ui/sidebar";

/** The way to everything that waits on the user, with how many things do. */
export function SidebarNeedsYouEntry() {
  const gt = useGT();
  const count = useAtomValue(needsYou.countAtom);
  const here = useLocation({ select: (location) => location.pathname === "/needs-you" });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <Link
      to="/needs-you"
      aria-current={here ? "page" : undefined}
      aria-label={count === 0 ? undefined : gt`Needs you, ${{ count }} waiting`}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
      }}
      className={cn(
        "mt-1 flex h-8 items-center gap-2 rounded-md px-2 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset",
        here && "bg-sidebar-row-hover text-sidebar-foreground",
      )}
    >
      <InboxIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
      <span className="min-w-0 flex-1 truncate">
        <T context="the page listing everything waiting on the user">Needs you</T>
      </span>
      {count === 0 ? null : (
        <span className="shrink-0 rounded-full bg-warning/15 px-1.5 text-2xs leading-4.5 font-semibold text-warning-foreground tabular-nums">
          {count}
        </span>
      )}
    </Link>
  );
}
