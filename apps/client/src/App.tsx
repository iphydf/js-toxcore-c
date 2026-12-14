import { createStackNavigator, NavigationContainer } from "nitro-ui-navigation";
import { useEffect, useRef, useSyncExternalStore, type ElementRef, type RefObject } from "react";

import { AddFriendScreen } from "./AddFriendScreen.tsx";
import { CallScreen } from "./CallScreen.tsx";
import { ChatScreen, GroupScreen } from "./ChatScreen.tsx";
import { ContactsScreen } from "./ContactsScreen.tsx";
import { DevicesScreen } from "./DevicesScreen.tsx";
import { ProfilesContext, SessionContext, useSessionState, type Routes } from "./context.ts";
import { ForwardScreen } from "./ForwardScreen.tsx";
import { FriendScreen } from "./FriendScreen.tsx";
import { GroupInfoScreen } from "./GroupInfoScreen.tsx";
import { LinkScreen } from "./LinkScreen.tsx";
import { NewGroupScreen } from "./NewGroupScreen.tsx";
import { ProfileScreen } from "./ProfileScreen.tsx";
import { ProfilesScreen } from "./ProfilesScreen.tsx";
import type { Profiles } from "./profiles.ts";
import type { SessionState, Source } from "./session.ts";
import { SettingsScreen } from "./SettingsScreen.tsx";

const Stack = createStackNavigator<Routes>();

type Navigation = ElementRef<typeof NavigationContainer>;

/** Get the friend in a call on this device, if any. */
function callKey(call: SessionState["call"]): string | null {
  return call === null || call.phase === "elsewhere" ? null : call.key;
}

/**
 * Show the call screen when a call starts. Leave it when the call ends. Back
 * leaves it too, but the call goes on: a bar leads back to it.
 */
function FollowCall({ navigation }: { navigation: RefObject<Navigation | null> }) {
  const key = callKey(useSessionState().call);
  useEffect(() => {
    const current = navigation.current;
    if (current === null || !current.isReady()) {
      return;
    }
    const shown = current.getCurrentRoute()?.name === "Call";
    if (key !== null && !shown) {
      current.navigate("Call");
    } else if (key === null && shown) {
      current.goBack();
    }
  }, [navigation, key]);
  return null;
}

/** Interface for external actions that open the app. */
export interface Opener {
  /** Show the chat of a notification tag, for a tapped notification. */
  openChat(tag: string): void;
  /** Prompt for a target chat to send shared content. */
  share(texts: readonly string[], files: readonly Source[]): void;
  /** Answer or reject a profile call from a notification. */
  answer(profile: string, answer: boolean): void;
}

/** Root app component for the active profile. `onReady` receives the external opener. */
export function App({
  profiles,
  onReady,
}: {
  profiles: Profiles;
  onReady?: (opener: Opener) => void;
}) {
  const { active } = useSyncExternalStore(profiles.subscribe, profiles.snapshot);
  const session = profiles.session(active);
  const navigation = useRef<Navigation>(null);
  /** The chat to show once another profile is on screen. */
  const pending = useRef<string | undefined>(undefined);
  const ready = useRef(false);
  const show = (key: string) => {
    const { contacts, groups } = profiles.session(profiles.snapshot().active).snapshot();
    const chat = contacts.some((c) => c.publicKey === key)
      ? { name: "Chat", params: { publicKey: key } }
      : groups.some((g) => g.chatId === key)
        ? { name: "Group", params: { chatId: key } }
        : undefined;
    if (chat !== undefined) {
      navigation.current?.reset({ index: 1, routes: [{ name: "Contacts" }, chat] });
    }
  };
  const openChat = (tag: string) => {
    const at = tag.indexOf("/");
    const id = tag.slice(0, at);
    if (id === profiles.snapshot().active) {
      show(tag.slice(at + 1));
    } else {
      pending.current = tag.slice(at + 1);
      profiles.activate(id);
    }
  };
  const share = (texts: readonly string[], files: readonly Source[]) => {
    navigation.current?.reset({
      index: 1,
      routes: [{ name: "Contacts" }, { name: "Forward", params: { texts, files } }],
    });
  };
  const answer = (profile: string, yes: boolean) => {
    if (yes) {
      profiles.activate(profile);
      profiles.session(profile).answerCall(false);
    } else {
      profiles.session(profile).hangUp();
    }
  };
  const started = () => {
    if (!ready.current) {
      ready.current = true;
      onReady?.({ openChat, share, answer });
    }
    if (pending.current !== undefined) {
      show(pending.current);
      pending.current = undefined;
    }
    // A call that started before the screens were ready.
    if (callKey(session.snapshot().call) !== null) {
      navigation.current?.navigate("Call");
    }
  };
  return (
    <ProfilesContext.Provider value={profiles}>
      <SessionContext.Provider value={session}>
        <NavigationContainer key={active} ref={navigation} onReady={started}>
          <Stack.Navigator initialRouteName="Contacts" screenOptions={{ headerShown: false }}>
            <Stack.Screen name="Contacts" component={ContactsScreen} />
            <Stack.Screen name="Chat" component={ChatScreen} />
            <Stack.Screen name="Friend" component={FriendScreen} />
            <Stack.Screen name="Group" component={GroupScreen} />
            <Stack.Screen name="GroupInfo" component={GroupInfoScreen} />
            <Stack.Screen name="Profile" component={ProfileScreen} />
            <Stack.Screen name="Profiles" component={ProfilesScreen} />
            <Stack.Screen name="Devices" component={DevicesScreen} />
            <Stack.Screen name="Settings" component={SettingsScreen} />
            <Stack.Screen name="Forward" component={ForwardScreen} />
            <Stack.Screen name="NewGroup" component={NewGroupScreen} />
            <Stack.Screen name="Link" component={LinkScreen} />
            <Stack.Screen name="Call" component={CallScreen} />
            <Stack.Screen
              name="AddFriend"
              component={AddFriendScreen}
              options={{ presentation: "modal", sheetInitialDetentIndex: "last" }}
            />
          </Stack.Navigator>
        </NavigationContainer>
        <FollowCall navigation={navigation} />
      </SessionContext.Provider>
    </ProfilesContext.Provider>
  );
}
