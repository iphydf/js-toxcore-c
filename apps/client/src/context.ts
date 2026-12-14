import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { createContext, useContext, useSyncExternalStore } from "react";

import type { Profiles } from "./profiles.ts";
import type { Session, SessionState, Source } from "./session.ts";

/** The route parameters of each screen. */
export type Routes = {
  Contacts: undefined;
  Chat: { publicKey: string };
  Friend: { publicKey: string };
  Group: { chatId: string };
  GroupInfo: { chatId: string };
  AddFriend: undefined;
  Profile: undefined;
  /** Switch, add and import profiles. */
  Profiles: undefined;
  /** Account device list (a home can also pair new devices from this screen). */
  Devices: undefined;
  Settings: undefined;
  Link: undefined;
  /** Target chat picker for forwarding messages or files. */
  Forward: { texts: readonly string[]; files: readonly Source[] };
  NewGroup: undefined;
  /** Active or ringing call screen on this device. */
  Call: undefined;
};

/** The props of a screen with parameters. */
export interface ScreenProps<Name extends keyof Routes> {
  route: { params: Routes[Name] };
}

export function useAppNavigation(): StackNavigationProp<Routes> {
  return useNavigation<StackNavigationProp<Routes>>();
}

export const ProfilesContext = createContext<Profiles | undefined>(undefined);

export function useProfiles(): Profiles {
  const profiles = useContext(ProfilesContext);
  if (profiles === undefined) {
    throw new Error("useProfiles outside of ProfilesContext");
  }
  return profiles;
}

export const SessionContext = createContext<Session | undefined>(undefined);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (session === undefined) {
    throw new Error("useSession outside of SessionContext");
  }
  return session;
}

export function useSessionState(): SessionState {
  const session = useSession();
  return useSyncExternalStore(session.subscribe, session.snapshot);
}
