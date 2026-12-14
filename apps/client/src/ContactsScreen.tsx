import { ToxError } from "js-toxcore-c";
import {
  List,
  ListDataSource,
  Text,
  View,
  useSafeAreaInsets,
  type ListItem,
  type ListRenderers,
} from "nitro-ui-renderer";
import { useLayoutEffect, useState, type ReactNode } from "react";

import { useAppNavigation, useSession, useSessionState } from "./context.ts";
import { device } from "./device.ts";
import {
  connectionName,
  peopleHere,
  presenceName,
  shortTime,
  spaced,
  statusName,
} from "./format.ts";
import addIcon from "./icons/add.svg";
import notificationsOffIcon from "./icons/notifications_off.svg";
import settingsIcon from "./icons/settings.svg";
import switchAccountIcon from "./icons/switch_account.svg";
import { muted } from "./store.ts";
import {
  groupTitle,
  preview as messageText,
  title,
  type Contact,
  type GroupContact,
  type Invite,
  type Message,
  type Request,
  type SessionState,
  type Summary,
} from "./session.ts";
import { useTheme, type Theme } from "./theme.ts";
import { AppBar, Avatar, Badge, Button, Field, Icon, Sheet, presenceColor, useTap } from "./ui.tsx";

type Rows = {
  request: Request;
  invite: Invite;
  chat: Chat;
  empty: { address: string };
};

/** Tagged union representing either a friend or a group entry in the chat list. */
type Chat =
  | { readonly kind: "friend"; readonly contact: Contact }
  | { readonly kind: "group"; readonly group: GroupContact };

/** Highlighted card container for pending friend requests and group invites. */
function Card({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingHorizontal: 12, paddingTop: 12 }}>
      <View
        style={{ background: theme.highlight, cornerRadius: 16 }}
        layout={{ padding: 16, gap: 12 }}
      >
        {children}
      </View>
    </View>
  );
}

function RequestRow({ request }: { request: Request }) {
  const theme = useTheme();
  const session = useSession();
  return (
    <Card>
      <Text fontSize={13} fontWeight="semibold" color={theme.accent}>
        Friend request
      </Text>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Avatar name={request.publicKey} publicKey={request.publicKey} />
        <Text fontSize={13} color={theme.secondary} layout={{ flex: 1 }}>
          {spaced(request.publicKey)}
        </Text>
      </View>
      {request.message !== "" && (
        <Text fontSize={16} color={theme.text}>
          {request.message}
        </Text>
      )}
      <View layout={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Button title="Decline" kind="plain" onPress={() => session.decline(request.publicKey)} />
        <Button title="Accept" onPress={() => session.accept(request.publicKey)} />
      </View>
    </Card>
  );
}

function messagePreview(last: Message, hideAfterZero = false): string {
  const from = last.outgoing ? "You: " : last.author !== undefined ? `${last.author}: ` : "";
  return from + messageText(last, hideAfterZero);
}

/**
 * Return the chat subtitle: prefer draft text over the newest message or
 * `otherwise`.
 */
function summaryLine(summary: Summary, otherwise: string, hideAfterZero = false): string {
  if (summary.draft.text.trim() !== "") {
    return `Draft: ${summary.draft.text.trim()}`;
  }
  return summary.last === undefined ? otherwise : messagePreview(summary.last, hideAfterZero);
}

function InviteRow({ invite }: { invite: Invite }) {
  const theme = useTheme();
  const session = useSession();
  const friend = useSessionState().contacts.find((c) => c.publicKey === invite.friend);
  const [error, setError] = useState<string>();
  const [password, setPassword] = useState("");
  const conference = invite.kind === "conference";
  const join = () => {
    try {
      session.join(invite, password);
    } catch (err) {
      if (!(err instanceof ToxError)) {
        throw err;
      }
      setError(`Couldn't join: ${err.code}`);
    }
  };
  return (
    <Card>
      <Text fontSize={13} fontWeight="semibold" color={theme.accent}>
        {`${conference ? "Conference" : "Group"} invite from ${friend === undefined ? "a friend" : title(friend)}`}
      </Text>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Avatar name={invite.groupName || "?"} publicKey={invite.data} group />
        <Text
          fontSize={16}
          fontWeight="semibold"
          color={theme.text}
          numberOfLines={2}
          layout={{ flex: 1 }}
        >
          {invite.groupName || (conference ? "A conference" : "A group")}
        </Text>
      </View>
      {!conference && <Field label="Password, if it has one" onChange={setPassword} />}
      {error !== undefined && (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      )}
      <View layout={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Button title="Decline" kind="plain" onPress={() => session.declineInvite(invite)} />
        <Button title="Join" onPress={join} />
      </View>
    </Card>
  );
}

/** Compute display fields (name, avatar, and preview line) for a chat row. */
function shown(chat: Chat, theme: Theme) {
  if (chat.kind === "group") {
    const { group } = chat;
    return {
      summary: group,
      name: groupTitle(group),
      key: group.chatId,
      line: summaryLine(group, group.topic || peopleHere(group)),
      typing: false,
      avatar: <Avatar name={groupTitle(group)} publicKey={group.chatId} group />,
    };
  }
  const { contact } = chat;
  return {
    summary: contact,
    name: title(contact),
    key: contact.publicKey,
    line: contact.typing
      ? "typing…"
      : summaryLine(
          contact,
          contact.statusMessage || presenceName(contact.connection, contact.status),
          contact.hideAfterZero
        ),
    typing: contact.typing,
    avatar: (
      <Avatar
        name={title(contact)}
        publicKey={contact.publicKey}
        picture={contact.avatar}
        presence={presenceColor(theme, contact.connection, contact.status)}
      />
    ),
  };
}

function ChatRow({ chat }: { chat: Chat }) {
  const theme = useTheme();
  const navigation = useAppNavigation();
  const row = shown(chat, theme);
  const tap = useTap(() =>
    chat.kind === "group"
      ? navigation.push("Group", { chatId: row.key })
      : navigation.push("Chat", { publicKey: row.key })
  );
  const { summary } = row;
  const unread = summary.unread > 0;
  return (
    <View
      gestureRecognizers={tap}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 16,
        paddingVertical: 10,
        gap: 14,
      }}
    >
      {row.avatar}
      <View layout={{ flex: 1, gap: 3 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={16}
            fontWeight={unread ? "bold" : "medium"}
            color={theme.text}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {row.name}
          </Text>
          {muted(summary.mute, Date.now()) && (
            <Icon image={notificationsOffIcon} size={16} color={theme.secondary} />
          )}
          <View layout={{ flex: 1 }} />
          {summary.last !== undefined && (
            <Text
              fontSize={13}
              color={unread ? theme.accent : theme.secondary}
              layout={{ flexShrink: 0 }}
            >
              {shortTime(summary.last.time)}
            </Text>
          )}
        </View>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={14}
            color={row.typing ? theme.accent : unread ? theme.text : theme.secondary}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {row.line}
          </Text>
          {unread && <Badge text={String(summary.unread)} color={theme.accent} />}
        </View>
      </View>
    </View>
  );
}

function EmptyRow({ address }: { address: string }) {
  const theme = useTheme();
  const navigation = useAppNavigation();
  return (
    <View layout={{ paddingHorizontal: 32, paddingVertical: 48, gap: 12, alignItems: "center" }}>
      <Text fontSize={20} fontWeight="semibold" color={theme.text}>
        No chats yet
      </Text>
      <Text fontSize={15} color={theme.secondary} textAlign="center">
        Add a friend with their Tox ID, or give them yours.
      </Text>
      <View layout={{ gap: 8, paddingTop: 8, alignSelf: "stretch" }}>
        <Button title="Add a friend" onPress={() => navigation.push("AddFriend")} />
        <Button
          title={`Copy my Tox ID (${address.slice(0, 8)}…)`}
          kind="plain"
          onPress={() => device.copy(address)}
        />
      </View>
    </View>
  );
}

const renderers: ListRenderers<Rows> = {
  request: ({ item }) => <RequestRow request={item.data} />,
  invite: ({ item }) => <InviteRow invite={item.data} />,
  chat: ({ item }) => <ChatRow chat={item.data} />,
  empty: ({ item }) => <EmptyRow address={item.data.address} />,
};

/** Return the timestamp of a chat's most recent message (used to sort recent chats first). */
function lastTime(chat: Chat): number {
  return (chat.kind === "group" ? chat.group : chat.contact).last?.time ?? 0;
}

function rows(state: SessionState): ListItem<Rows>[] {
  const items: ListItem<Rows>[] = [];
  for (const request of state.requests) {
    items.push({ key: request.publicKey, type: "request", data: request });
  }
  for (const invite of state.invites) {
    items.push({ key: invite.data, type: "invite", data: invite });
  }
  const chats: Chat[] = [
    ...state.contacts.map((contact) => ({ kind: "friend" as const, contact })),
    ...state.groups.map((group) => ({ kind: "group" as const, group })),
  ];
  // Array.prototype.sort is stable. Chats that do not have any messages just keep their existing order.
  chats.sort((a, b) => lastTime(b) - lastTime(a));
  for (const chat of chats) {
    const key = chat.kind === "group" ? chat.group.chatId : chat.contact.publicKey;
    items.push({ key, type: "chat", data: chat });
  }
  if (chats.length === 0) {
    items.push({ key: "empty", type: "empty", data: { address: state.address } });
  }
  return items;
}

/** Format the current connection type and user status (such as Away or Busy). */
function presenceLine(state: SessionState): string {
  if (state.connection === "NONE") {
    return "Connecting…";
  }
  const connection = connectionName(state.connection);
  return state.status === "NONE" ? connection : `${statusName(state.status)} · ${connection}`;
}

export function ContactsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useAppNavigation();
  const state = useSessionState();
  const [adding, setAdding] = useState(false);
  const [source] = useState(
    () =>
      new ListDataSource<Rows>({
        isContentEqualByType: {
          request: (a, b) => a.data === b.data,
          invite: (a, b) => a.data === b.data,
          chat: (a, b) =>
            a.data.kind === "group"
              ? b.data.kind === "group" && a.data.group === b.data.group
              : b.data.kind === "friend" && a.data.contact === b.data.contact,
          empty: (a, b) => a.data.address === b.data.address,
        },
      })
  );
  useLayoutEffect(() => {
    source.replaceData(rows(state), true);
  }, [source, state]);
  return (
    <View style={{ background: theme.card }} layout={{ flex: 1 }}>
      <AppBar
        back={false}
        title={state.name || "Set your name"}
        titleColor={state.name === "" ? theme.accent : undefined}
        subtitle={presenceLine(state)}
        leading={
          <Avatar
            name={state.name || "?"}
            publicKey={state.address}
            size={40}
            picture={state.avatar}
            presence={presenceColor(theme, state.connection, state.status)}
          />
        }
        onTitlePress={() => navigation.push("Profile")}
        actions={[
          { icon: switchAccountIcon, onPress: () => navigation.push("Profiles") },
          { icon: addIcon, onPress: () => setAdding(true) },
          { icon: settingsIcon, onPress: () => navigation.push("Settings") },
        ]}
      />
      <List
        dataSource={source}
        renderers={renderers}
        contentPadding={{ top: 4, bottom: insets.bottom + 16 }}
        layout={{ flex: 1 }}
      />
      {adding && (
        <Sheet
          close={() => setAdding(false)}
          items={[
            { title: "Add a friend", onPress: () => navigation.push("AddFriend") },
            { title: "Start or join a group", onPress: () => navigation.push("NewGroup") },
          ]}
        />
      )}
    </View>
  );
}
