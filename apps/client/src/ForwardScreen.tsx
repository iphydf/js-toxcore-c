import { Text, View } from "nitro-ui-renderer";

import { useAppNavigation, useSession, useSessionState, type ScreenProps } from "./context.ts";
import { groupTitle, title, type Chat } from "./session.ts";
import { useTheme } from "./theme.ts";
import { Avatar, Page, Section, useTap } from "./ui.tsx";

function Target({
  name,
  keyHex,
  group,
  picture,
  detail,
  onPress,
}: {
  name: string;
  keyHex: string;
  group: boolean;
  picture?: string | undefined;
  detail: string;
  onPress: () => void;
}) {
  const theme = useTheme();
  const tap = useTap(onPress);
  return (
    <View
      gestureRecognizers={tap}
      layout={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 8 }}
    >
      <Avatar name={name} publicKey={keyHex} size={40} group={group} picture={picture} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.text} numberOfLines={1}>
          {name}
        </Text>
        {detail !== "" && (
          <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
            {detail}
          </Text>
        )}
      </View>
    </View>
  );
}

/**
 * Screen for picking a target chat when forwarding messages or sharing from
 * another app. Text can be sent anywhere, but files can only be sent to friends.
 */
export function ForwardScreen({ route }: ScreenProps<"Forward">) {
  const { texts, files } = route.params;
  const session = useSession();
  const navigation = useAppNavigation();
  const state = useSessionState();
  const send = (chat: Chat | undefined, open: () => void) => {
    if (chat === undefined) {
      return;
    }
    for (const text of texts) {
      chat.send(text);
    }
    if (chat.files && files.length > 0) {
      chat.sendFiles(files);
    }
    open();
  };
  const filesOnly = texts.length === 0;
  const what = [
    texts.length === 1 ? "1 message" : texts.length > 1 ? `${texts.length} messages` : "",
    files.length === 1 ? "1 file" : files.length > 1 ? `${files.length} files` : "",
  ]
    .filter((s) => s !== "")
    .join(" and ");
  return (
    <Page title="Send to">
      <Section title={`Send ${what || "nothing"} to`} gap={4}>
        {state.contacts.map((contact) => (
          <Target
            key={contact.publicKey}
            name={title(contact)}
            keyHex={contact.publicKey}
            group={false}
            picture={contact.avatar}
            detail=""
            onPress={() =>
              send(session.chat(contact.publicKey), () =>
                navigation.replace("Chat", { publicKey: contact.publicKey })
              )
            }
          />
        ))}
        {!filesOnly &&
          state.groups.map((group) => (
            <Target
              key={group.chatId}
              name={groupTitle(group)}
              keyHex={group.chatId}
              group
              detail={files.length > 0 ? "Only the messages: files go to friends" : ""}
              onPress={() =>
                send(session.groupChat(group.chatId), () =>
                  navigation.replace("Group", { chatId: group.chatId })
                )
              }
            />
          ))}
      </Section>
    </Page>
  );
}
