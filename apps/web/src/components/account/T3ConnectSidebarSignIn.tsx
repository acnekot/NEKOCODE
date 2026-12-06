import { T } from "gt-react";
import { LogInIcon, UserIcon } from "lucide-react";

import { openRelayAccount, openRelaySignIn, useRelayAuth } from "../../cloud/relayAccount";
import { Button } from "../ui/button";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

export function T3ConnectSidebarAvatar() {
  const { isLoaded, isSignedIn, user } = useRelayAuth();
  if (!isLoaded || !isSignedIn || !user) return null;

  return (
    <Button
      size="icon-sm"
      variant="ghost"
      className="mb-1"
      aria-label={user.username}
      title={user.username}
      onClick={() => openRelayAccount("account")}
    >
      <UserIcon />
    </Button>
  );
}

export function T3ConnectSidebarSignIn() {
  const { isLoaded, isSignedIn } = useRelayAuth();
  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openRelaySignIn}>
          <LogInIcon />
          <span>
            <T>Sign in to Neko Connect</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
