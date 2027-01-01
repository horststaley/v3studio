import { Link, useLocation } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useSidebarMobile } from "../ui/sidebar";

/** A page's row above the thread list, marked while that page is open. */
export function SidebarPageEntry({
  to,
  icon: Icon,
  "aria-label": ariaLabel,
  trailing,
  children,
}: {
  readonly to: "/needs-you" | "/workflows";
  readonly icon: LucideIcon;
  readonly "aria-label"?: string | undefined;
  readonly trailing?: ReactNode;
  readonly children: ReactNode;
}) {
  const here = useLocation({ select: (location) => location.pathname === to });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <Link
      to={to}
      aria-current={here ? "page" : undefined}
      aria-label={ariaLabel}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
      }}
      className={cn(
        "mt-1 flex h-8 items-center gap-2 rounded-md px-2 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset",
        here && "bg-sidebar-row-hover text-sidebar-foreground",
      )}
    >
      <Icon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing}
    </Link>
  );
}
