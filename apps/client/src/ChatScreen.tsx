import {
  Image,
  List,
  ListDataSource,
  LongPressGestureRecognizer,
  Text,
  TextInput,
  View,
  useKeyboardInset,
  useSafeAreaInsets,
  type ListItem,
  type ListRenderers,
  type Corner,
  type TextInputRef,
} from "nitro-ui-renderer";
import { ImageFactory, ImageLoader } from "nitro-ui-renderer/hybrids";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { useAppNavigation, useSession, useSessionState, type ScreenProps } from "./context.ts";
import { device } from "./device.ts";
import {
  clock,
  dayAndTime,
  dayHeading,
  fileSize,
  peopleHere,
  presenceName,
  sameDay,
} from "./format.ts";
import addIcon from "./icons/add.svg";
import callIcon from "./icons/call.svg";
import closeIcon from "./icons/close.svg";
import contentCopyIcon from "./icons/content_copy.svg";
import descriptionIcon from "./icons/description.svg";
import forwardIcon from "./icons/forward.svg";
import infoIcon from "./icons/info.svg";
import sendIcon from "./icons/send.fill.svg";
import videocamIcon from "./icons/videocam.svg";
import {
  callText,
  groupTitle,
  preview,
  title,
  type Chat,
  type Contact,
  type Draft,
  type GroupContact,
  type Message,
  type Recipient,
} from "./session.ts";
import {
  emojiOnly,
  findLinks,
  geoUri,
  location,
  quoted,
  shownText,
  textParts,
  unquoted,
} from "./text.ts";
import { avatarColor, useTheme } from "./theme.ts";
import {
  AppBar,
  Avatar,
  Button,
  Icon,
  IconButton,
  Sheet,
  presenceColor,
  useBack,
  useTap,
  type SheetItem,
} from "./ui.tsx";

type Rows = {
  older: Record<string, never>;
  day: { time: number };
  message: {
    message: Message;
    /** Whether the message starts a run of messages from one sender. */
    first: boolean;
    /** Whether it ends the run. The last message of a run shows the time. */
    last: boolean;
    selected: boolean | null;
    hideAfterZero: boolean;
  };
};

/**
 * Share a timestamp between consecutive messages from the same sender within this
 * interval.
 */
const RUN_MS = 5 * 60_000;

/** Round bubbles by this much. */
const BUBBLE_RADIUS = 20;
/** Round less where two bubbles of a run meet. */
const JOINED_RADIUS = 4;

/** File names that show as pictures. */
const PICTURE = /\.(png|jpe?g|gif|webp|bmp|heic)$/i;

/** This interface defines chat row actions. */
interface ChatActions {
  readonly chat: Chat;
  /** Open the menu of a message. */
  menu(message: Message): void;
  /** In selection, select or unselect a message. */
  toggle(message: Message): void;
  selecting: boolean;
  /** Save a received file to Downloads. */
  save(message: Message, path: string): void;
}

const ChatContext = createContext<ChatActions | undefined>(undefined);

function OlderRow() {
  const theme = useTheme();
  const actions = useContext(ChatContext);
  const tap = useTap(() => actions?.chat.loadOlder());
  return (
    <Text
      gestureRecognizers={tap}
      fontSize={15}
      color={theme.accent}
      layout={{ padding: 12, alignSelf: "center" }}
    >
      Show older messages
    </Text>
  );
}

function DayRow({ time }: { time: number }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={13}
      fontWeight="semibold"
      color={theme.secondary}
      layout={{ alignSelf: "center", paddingTop: 12, paddingBottom: 4 }}
    >
      {dayHeading(time)}
    </Text>
  );
}

/** Format message delivery status. */
function progress(message: Message, receipts: boolean): string {
  if (message.failed !== undefined) {
    return message.failed === "" ? "not sent" : `not sent: ${message.failed}`;
  }
  if (message.file !== undefined || message.call !== undefined) {
    return "";
  }
  if (message.delivered) {
    return receipts ? "✓✓" : "✓";
  }
  return message.sent === true ? "✓" : "waiting";
}

/** Get the corners to round fully: not those where two bubbles of a run meet. */
function roundCorners(outgoing: boolean, first: boolean, last: boolean): Corner[] {
  const near = outgoing
    ? (["topLeft", "bottomLeft"] as const)
    : (["topRight", "bottomRight"] as const);
  const [top, bottom] = outgoing
    ? (["topRight", "bottomRight"] as const)
    : (["topLeft", "bottomLeft"] as const);
  return [...near, ...(first ? [top] : []), ...(last ? [bottom] : [])];
}

/** Format file transfer progress as size/progress and an optional state note. */
function fileState(message: Message): { amount: string; note?: string } {
  const file = message.file!;
  const size = fileSize(file.size);
  switch (file.state) {
    case "offered":
      return message.outgoing ? { amount: size, note: "waiting" } : { amount: size };
    case "going":
      return file.done === 0
        ? { amount: size, note: "starting" }
        : { amount: `${fileSize(file.done)} of ${size}` };
    case "paused":
      return {
        amount: message.outgoing ? size : `${fileSize(file.done)} of ${size}`,
        note: "waits for them",
      };
    case "done":
      return { amount: size };
    case "stopped":
      return { amount: size, note: "stopped" };
  }
}

/** A picture from a file on the device. */
function Picture({ path }: { path: string }) {
  const loader = useMemo(() => new ImageLoader(() => ImageFactory.loadFromFileAsync(path)), [path]);
  return (
    <Image
      image={loader}
      resizeMode="cover"
      style={{ cornerRadius: 10 }}
      layout={{ width: 220, height: 220 }}
    />
  );
}

/** Get a short file extension to show on a file card, or "" for none. */
function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot < 1 ? "" : name.slice(dot + 1);
  return ext.length > 0 && ext.length <= 4 ? ext.toUpperCase() : "";
}

/** Show a button on a file card. Its text has the colour of the bubble text. */
function CardButton({
  title,
  color,
  onPress,
}: {
  title: string;
  color: string;
  onPress: () => void;
}) {
  const tap = useTap(onPress);
  return (
    <Text
      gestureRecognizers={tap}
      fontSize={15}
      fontWeight="semibold"
      color={color}
      layout={{ paddingVertical: 6, paddingHorizontal: 4 }}
    >
      {title}
    </Text>
  );
}

function FileBody({ message, color }: { message: Message; color: string }) {
  const theme = useTheme();
  const actions = useContext(ChatContext);
  const chat = actions?.chat;
  const file = message.file!;
  const path = file.state === "done" ? file.path : undefined;
  const picture = PICTURE.test(message.text) && path !== undefined;
  const open = useTap(() => {
    if (path !== undefined) {
      device.view(path, "");
    }
  });
  const state = fileState(message);
  const ext = extension(message.text);
  const moving = file.state === "going" || file.state === "paused";
  return (
    <View layout={{ gap: 8, minWidth: 200 }}>
      {picture ? (
        <View gestureRecognizers={open}>
          <Picture path={path} />
        </View>
      ) : (
        <View
          gestureRecognizers={open}
          layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}
        >
          <View
            style={{ background: `${color}22`, cornerRadius: 10 }}
            layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            {ext === "" ? (
              <Icon image={descriptionIcon} color={color} />
            ) : (
              <Text fontSize={12} fontWeight="bold" color={color}>
                {ext}
              </Text>
            )}
          </View>
          <View layout={{ flexShrink: 1, gap: 2 }}>
            <Text fontSize={16} color={color} numberOfLines={2}>
              {message.text}
            </Text>
            <Text fontSize={13} color={color} style={{ opacity: 0.8 }}>
              {state.note === undefined ? state.amount : `${state.amount} · ${state.note}`}
            </Text>
          </View>
        </View>
      )}
      {picture && (
        <Text fontSize={13} color={color} style={{ opacity: 0.8 }} numberOfLines={1}>
          {`${message.text} · ${state.amount}`}
        </Text>
      )}
      {moving && file.size > 0 && (
        <View style={{ background: `${color}33`, cornerRadius: 2 }} layout={{ height: 4 }}>
          <View
            style={{ background: message.outgoing ? color : theme.accent, cornerRadius: 2 }}
            layout={{ height: 4, width: `${Math.min(100, (100 * file.done) / file.size)}%` }}
          />
        </View>
      )}
      {!message.outgoing && file.state === "offered" && chat !== undefined && (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Button title="Decline" kind="plain" onPress={() => chat.answer(message.id, false)} />
          <Button title="Accept" onPress={() => chat.answer(message.id, true)} />
        </View>
      )}
      {moving && chat !== undefined && (
        <View layout={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <CardButton title="Stop" color={color} onPress={() => chat.cancel(message.id)} />
        </View>
      )}
      {path !== undefined && (
        <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 12 }}>
          {!message.outgoing && actions !== undefined && (
            <CardButton title="Save" color={color} onPress={() => actions.save(message, path)} />
          )}
          <CardButton title="Open" color={color} onPress={() => device.view(path, "")} />
        </View>
      )}
    </View>
  );
}

function TextBody({
  message,
  color,
  hideAfterZero,
}: {
  message: Message;
  color: string;
  hideAfterZero: boolean;
}) {
  const text = shownText(message.text, hideAfterZero);
  if (location(text) !== null) {
    return (
      <Text fontSize={16} color={color}>
        📍 Location
      </Text>
    );
  }
  if (!message.action && emojiOnly(text)) {
    return (
      <Text fontSize={44} color={color}>
        {text}
      </Text>
    );
  }
  const parts = textParts(text);
  return (
    <View layout={{ gap: 4 }}>
      {parts.map((part, i) =>
        part.quote ? (
          <View key={i} layout={{ flexDirection: "row", gap: 8 }}>
            <View
              style={{ background: color, opacity: 0.5 }}
              layout={{ width: 3, alignSelf: "stretch" }}
            />
            <Text fontSize={15} color={color} style={{ opacity: 0.75 }} layout={{ flexShrink: 1 }}>
              {part.text}
            </Text>
          </View>
        ) : (
          <Text key={i} fontSize={16} color={color}>
            {message.action && i === 0 ? `* ${part.text}` : part.text}
          </Text>
        )
      )}
    </View>
  );
}

function MessageRow({
  message,
  first,
  last,
  selected,
  hideAfterZero,
}: {
  message: Message;
  first: boolean;
  last: boolean;
  selected: boolean | null;
  hideAfterZero: boolean;
}) {
  const theme = useTheme();
  const actions = useContext(ChatContext);
  const outgoing = message.outgoing;
  const status = outgoing ? progress(message, actions?.chat.receipts ?? false) : "";
  const press = useMemo(() => {
    const gesture = new LongPressGestureRecognizer();
    return [gesture];
  }, []);
  const latest = useRef(actions);
  latest.current = actions;
  useLayoutEffect(() => {
    press[0]!.onLongPress = (recognizer) => {
      // Trigger when the long press begins.
      if (recognizer.state === 1) {
        latest.current?.menu(message);
      }
    };
  }, [press, message]);
  const tap = useTap(() => {
    if (latest.current?.selecting === true) {
      latest.current.toggle(message);
    }
  });
  const color = outgoing ? theme.onOutgoing : theme.text;
  // Show who a private message is for on every bubble.
  const tag = message.private
    ? message.to !== undefined
      ? `Only to ${message.to.name}`
      : (message.author ?? "Only to you")
    : first
      ? message.author
      : undefined;
  const privateFromAuthor =
    message.private && message.to === undefined && message.author !== undefined;
  return (
    <View
      gestureRecognizers={[...press, ...tap]}
      style={{ background: selected === true ? theme.selection : undefined }}
      layout={{
        paddingHorizontal: 12,
        paddingTop: first ? 8 : 1,
        paddingBottom: 1,
        alignItems: outgoing ? "flex-end" : "flex-start",
      }}
    >
      {/* Clipping the rounder bubble to a less round box rounds the joins less. */}
      <View
        style={{ cornerRadius: JOINED_RADIUS }}
        layout={{ maxWidth: "80%", overflow: "hidden" }}
      >
        <View
          style={{
            background: outgoing ? theme.outgoing : theme.incoming,
            cornerRadius: BUBBLE_RADIUS,
            maskedCorners: roundCorners(outgoing, first, last),
          }}
          layout={{ paddingHorizontal: 12, paddingVertical: 8, gap: 2 }}
        >
          {tag !== undefined && (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text
                fontSize={13}
                fontWeight="semibold"
                color={
                  outgoing
                    ? theme.onOutgoing
                    : avatarColor(message.authorKey ?? message.author ?? "")
                }
                numberOfLines={1}
                layout={{ flexShrink: 1 }}
              >
                {tag}
              </Text>
              {privateFromAuthor && (
                <Text
                  fontSize={12}
                  color={outgoing ? theme.onOutgoing : theme.secondary}
                  layout={{ flexShrink: 0 }}
                >
                  only to you
                </Text>
              )}
            </View>
          )}
          {message.file !== undefined ? (
            <FileBody message={message} color={color} />
          ) : message.call !== undefined ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon image={message.call.video ? videocamIcon : callIcon} size={20} color={color} />
              <Text fontSize={16} color={color}>
                {callText(message)}
              </Text>
            </View>
          ) : (
            <TextBody message={message} color={color} hideAfterZero={hideAfterZero} />
          )}
          {(last || status !== "") && (
            <View
              layout={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-end" }}
            >
              {last && (
                <Text fontSize={11} color={outgoing ? theme.onOutgoing : theme.secondary}>
                  {clock(message.time)}
                </Text>
              )}
              {status !== "" && (
                <Text fontSize={11} color={outgoing ? theme.onOutgoing : theme.secondary}>
                  {status}
                </Text>
              )}
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

const renderers: ListRenderers<Rows> = {
  older: () => <OlderRow />,
  day: ({ item }) => <DayRow time={item.data.time} />,
  message: ({ item }) => (
    <MessageRow
      message={item.data.message}
      first={item.data.first}
      last={item.data.last}
      selected={item.data.selected}
      hideAfterZero={item.data.hideAfterZero}
    />
  ),
};

/** Whether two messages are in one run: from one sender, close together on one day. */
function sameRun(a: Message, b: Message): boolean {
  return (
    a.outgoing === b.outgoing &&
    a.author === b.author &&
    b.time - a.time <= RUN_MS &&
    sameDay(a.time, b.time)
  );
}

function rows(
  messages: readonly Message[],
  older: boolean,
  selected: ReadonlySet<string> | null,
  hideAfterZero: boolean
): ListItem<Rows>[] {
  const items: ListItem<Rows>[] = older ? [{ key: "older", type: "older", data: {} }] : [];
  messages.forEach((message, i) => {
    const before = messages[i - 1];
    if (before === undefined || !sameDay(before.time, message.time)) {
      items.push({ key: `day ${message.id}`, type: "day", data: { time: message.time } });
    }
    const next = messages[i + 1];
    const last = next === undefined || !sameRun(message, next);
    items.push({
      key: message.id,
      type: "message",
      data: {
        message,
        first: before === undefined || !sameRun(before, message),
        last,
        selected: selected === null ? null : selected.has(message.id),
        hideAfterZero,
      },
    });
  });
  return items;
}

/** Show the friend and the call buttons over the chat. */
function FriendBar({ contact }: { contact: Contact }) {
  const theme = useTheme();
  const navigation = useAppNavigation();
  const session = useSession();
  const { call } = useSessionState();
  const info = () => navigation.push("Friend", { publicKey: contact.publicKey });
  const elsewhere = call?.key === contact.publicKey && call.phase === "elsewhere";
  const callable = contact.connection !== "NONE" && call === null;
  const name = title(contact);
  return (
    <AppBar
      title={name}
      subtitle={
        elsewhere
          ? "In a call on another device"
          : contact.typing
            ? "typing…"
            : contact.statusMessage || presenceName(contact.connection, contact.status)
      }
      subtitleColor={contact.typing ? theme.accent : undefined}
      leading={
        <Avatar
          name={name}
          publicKey={contact.publicKey}
          size={40}
          picture={contact.avatar}
          presence={presenceColor(theme, contact.connection, contact.status)}
        />
      }
      onTitlePress={info}
      actions={[
        {
          icon: callIcon,
          onPress: () => session.placeCall(contact.publicKey, false),
          disabled: !callable,
        },
        {
          icon: videocamIcon,
          onPress: () => session.placeCall(contact.publicKey, true),
          disabled: !callable,
        },
        { icon: infoIcon, onPress: info },
      ]}
    />
  );
}

/** Put the group name and topic over the chat. */
function GroupBar({ group }: { group: GroupContact }) {
  const navigation = useAppNavigation();
  const info = () => navigation.push("GroupInfo", { chatId: group.chatId });
  const here = peopleHere(group);
  const name = groupTitle(group);
  return (
    <AppBar
      title={name}
      subtitle={group.topic === "" ? here : `${here} · ${group.topic}`}
      leading={<Avatar name={name} publicKey={group.chatId} size={40} group />}
      onTitlePress={info}
      actions={[{ icon: infoIcon, onPress: info }]}
    />
  );
}

/** The bar while messages are selected. */
function SelectionBar({
  count,
  onCopy,
  onForward,
  onClear,
}: {
  count: number;
  onCopy: () => void;
  onForward: () => void;
  onClear: () => void;
}) {
  return (
    <AppBar
      title={`${count} selected`}
      close={onClear}
      actions={[
        { icon: contentCopyIcon, onPress: onCopy, disabled: count === 0 },
        { icon: forwardIcon, onPress: onForward, disabled: count === 0 },
      ]}
    />
  );
}

function Separator() {
  const theme = useTheme();
  return <View style={{ background: theme.border }} layout={{ height: 1 }} />;
}

/** Render a dismissible banner above the composer such as "Reply to Bob". */
function ComposerNote({
  label,
  text,
  onClose,
}: {
  label: string;
  text?: string;
  onClose: () => void;
}) {
  const theme = useTheme();
  return (
    <View
      style={{ background: theme.card }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        paddingTop: 8,
      }}
    >
      <View style={{ background: theme.accent }} layout={{ width: 3, alignSelf: "stretch" }} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={13} fontWeight="semibold" color={theme.accent} numberOfLines={1}>
          {label}
        </Text>
        {text !== undefined && (
          <Text fontSize={14} color={theme.secondary} numberOfLines={1}>
            {text}
          </Text>
        )}
      </View>
      <IconButton icon={closeIcon} onPress={onClose} color={theme.secondary} />
    </View>
  );
}

/** The round button that sends what's in the composer. */
function SendButton({ onPress, disabled }: { onPress: () => void; disabled: boolean }) {
  const theme = useTheme();
  const tap = useTap(onPress);
  return (
    <View
      gestureRecognizers={disabled ? undefined : tap}
      style={{ background: disabled ? theme.field : theme.accent, cornerRadius: 22 }}
      layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon image={sendIcon} size={22} color={disabled ? theme.offline : theme.onAccent} />
    </View>
  );
}

function Composer({ chat, draft, onAttach }: { chat: Chat; draft: Draft; onAttach: () => void }) {
  const theme = useTheme();
  const input = useRef<TextInputRef>(null);
  const [text, setText] = useState(draft.text);
  const typing = text.trim() !== "";
  useEffect(() => {
    chat.setTyping(typing);
  }, [chat, typing]);
  // Save only the draft text and ignore external reply state.
  const latest = useRef(draft);
  latest.current = draft;
  const change = (next: string) => {
    setText(next);
    chat.setDraft({ ...latest.current, text: next });
  };
  const send = () => {
    const reply = draft.reply;
    // Do not quote /me actions.
    const action = text.trim().startsWith("/me ");
    const message = reply === undefined || action ? text : `${quoted(reply.text)}\n${text}`;
    chat.send(message, draft.to);
    input.current?.setText("");
    setText("");
    chat.setDraft({ text: "" });
  };
  return (
    <View style={{ background: theme.card }}>
      {draft.reply !== undefined && (
        <ComposerNote
          label={`Reply to ${draft.reply.name}`}
          text={unquoted(draft.reply.text)}
          onClose={() => chat.setDraft({ ...draft, reply: undefined })}
        />
      )}
      {draft.to !== undefined && (
        <ComposerNote
          label={`Only to ${draft.to.name}`}
          onClose={() => chat.setDraft({ ...draft, to: undefined })}
        />
      )}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 6 }}>
        <IconButton icon={addIcon} onPress={onAttach} color={theme.accent} />
        <TextInput
          ref={input}
          multiline
          defaultValue={draft.text}
          placeholder={draft.to === undefined ? "Message" : `Message to ${draft.to.name}`}
          onTextChanged={(c) => change(c.text)}
          style={{ background: theme.field, cornerRadius: 22 }}
          layout={{ flex: 1, height: 44, paddingHorizontal: 16, paddingVertical: 8 }}
        />
        <SendButton onPress={send} disabled={!typing} />
      </View>
    </View>
  );
}

/** Return the author display name for copies and replies. */
function authorOf(message: Message, me: string, other: string): string {
  return message.outgoing ? me || "You" : (message.author ?? other);
}

/** Get the text of a message to copy or forward, or null for calls and files. */
function copyText(message: Message, author: string, hideAfterZero: boolean): string | null {
  if (message.file !== undefined || message.call !== undefined) {
    return null;
  }
  const text = shownText(message.text, hideAfterZero);
  return message.action ? `* ${author} ${text}` : text;
}

/** The rows of message info. */
function info(message: Message): [string, string][] {
  const rows: [string, string][] = [];
  if (message.call !== undefined) {
    rows.push(["Call", callText(message)]);
  }
  if (message.file !== undefined) {
    rows.push(["File", `${message.text}, ${fileSize(message.file.size)}`]);
  }
  if (message.outgoing) {
    rows.push(["Sent", dayAndTime(message.time)]);
    if (message.call === undefined && message.file === undefined) {
      rows.push(["Delivered", message.delivered ? "Yes" : "Not yet"]);
    }
  } else {
    rows.push(["Received", dayAndTime(message.time)]);
    if (message.author !== undefined) {
      rows.push(["From", message.author]);
    }
  }
  if (message.failed !== undefined) {
    rows.push(["Not sent", message.failed || "The home couldn't send it"]);
  }
  return rows;
}

function InfoRows({ message }: { message: Message }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingHorizontal: 20, paddingBottom: 8, gap: 8 }}>
      {info(message).map(([label, value]) => (
        <View key={label} layout={{ gap: 2 }}>
          <Text fontSize={13} color={theme.secondary}>
            {label}
          </Text>
          <Text fontSize={16} color={theme.text}>
            {value}
          </Text>
        </View>
      ))}
    </View>
  );
}

type Overlay =
  | { type: "menu"; message: Message }
  | { type: "info"; message: Message }
  | { type: "attach" }
  | { type: "notice"; text: string };

function ChatView({
  chat,
  chatKey,
  name,
  draft,
  header,
  group,
  hideAfterZero,
}: {
  chat: Chat;
  chatKey: string;
  name: string;
  draft: Draft;
  header: ReactNode;
  group: GroupContact | undefined;
  hideAfterZero: boolean;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  const navigation = useAppNavigation();
  const me = useSessionState().name;
  const { messages, older } = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string> | null>(null);
  useBack(selected === null ? undefined : () => setSelected(null));
  const [source] = useState(
    () =>
      new ListDataSource<Rows>({
        isContentEqualByType: {
          message: (a, b) =>
            a.data.message === b.data.message &&
            a.data.first === b.data.first &&
            a.data.last === b.data.last &&
            a.data.selected === b.data.selected &&
            a.data.hideAfterZero === b.data.hideAfterZero,
          day: (a, b) => sameDay(a.data.time, b.data.time),
          older: () => true,
        },
      })
  );
  useLayoutEffect(() => {
    source.replaceData(rows(messages, older, selected, hideAfterZero));
  }, [source, messages, older, selected, hideAfterZero]);
  useEffect(() => chat.open(), [chat]);
  const last = messages.at(-1);
  const close = () => setOverlay(null);
  const author = (m: Message) => authorOf(m, me, name);

  const forward = (picked: readonly Message[]) => {
    const texts = picked.flatMap((m) => {
      const text = copyText(m, author(m), hideAfterZero);
      return text === null ? [] : [text];
    });
    const files = picked.flatMap((m) =>
      m.file?.state === "done" && m.file.path !== undefined
        ? [{ uri: m.file.path, name: m.text, size: m.file.size }]
        : []
    );
    navigation.push("Forward", { texts, files });
  };

  const save = (m: Message, path: string) =>
    setOverlay({ type: "notice", text: `Saved as ${device.saveToDownloads(path, m.text)}` });
  const menuItems = (m: Message): SheetItem[] => {
    const items: SheetItem[] = [];
    const text = copyText(m, author(m), hideAfterZero);
    const file = m.file;
    if (m.call === undefined) {
      items.push({
        title: "Reply",
        onPress: () =>
          chat.setDraft({
            ...draft,
            reply: { name: author(m), text: text === null ? preview(m) : unquoted(text) },
          }),
      });
    }
    if (text !== null) {
      items.push({ title: "Copy", onPress: () => device.copy(text) });
    }
    if (text !== null || (file?.state === "done" && file.path !== undefined)) {
      items.push({ title: "Forward", onPress: () => forward([m]) });
    }
    if (text !== null) {
      const place = location(text);
      if (place !== null) {
        items.push({ title: "Open the location", onPress: () => device.open(geoUri(place)) });
      }
      for (const link of findLinks(text).slice(0, 3)) {
        items.push({
          title: `Open ${link.url.replace(/^mailto:/, "")}`,
          onPress: () => device.open(link.url),
        });
      }
    }
    if (file !== undefined && file.state === "done" && file.path !== undefined) {
      const path = file.path;
      items.push({ title: "Open", onPress: () => device.view(path, "") });
      items.push({ title: "Save to Downloads", onPress: () => save(m, path) });
    }
    if (file !== undefined && !m.outgoing && file.state === "offered") {
      items.push({ title: "Accept", onPress: () => chat.answer(m.id, true) });
      items.push({ title: "Decline", onPress: () => chat.answer(m.id, false), danger: true });
    }
    if (file !== undefined && (file.state === "going" || file.state === "paused")) {
      items.push({ title: "Stop", onPress: () => chat.cancel(m.id), danger: true });
    }
    if (group !== undefined && !m.outgoing && m.authorKey !== undefined && group.kind === "group") {
      const to: Recipient = { key: m.authorKey, name: m.author ?? "" };
      items.push({ title: "Message privately", onPress: () => chat.setDraft({ ...draft, to }) });
    }
    items.push({ title: "Select", onPress: () => setSelected(new Set([m.id])) });
    items.push({ title: "Message info", onPress: () => setOverlay({ type: "info", message: m }) });
    return items;
  };

  const attachItems: SheetItem[] = [
    {
      title: "Files",
      onPress: () => {
        void device.pickFiles().then((files) => {
          if (files.length > 0) {
            chat.sendFiles(files);
          }
        });
      },
    },
    {
      title: "Camera",
      onPress: () => {
        const path = `${device.filesDir}/camera/${Date.now()}.jpg`;
        void device.takePicture(path).then((taken) => {
          if (taken) {
            const name = path.slice(path.lastIndexOf("/") + 1);
            chat.sendFiles([{ uri: path, name, size: device.sizeOf(path) }]);
          }
        });
      },
    },
    {
      title: "Location",
      onPress: () => {
        setOverlay({ type: "notice", text: "Finding where you are…" });
        void device.findPlace().then((place) => {
          if (place === undefined) {
            setOverlay({
              type: "notice",
              text: "Couldn't find where you are. Check that location is on, then try again.",
            });
          } else {
            setOverlay(null);
            chat.send(geoUri(place), draft.to);
          }
        });
      },
    },
  ];

  const picked = selected === null ? [] : messages.filter((m) => selected.has(m.id));
  const actions: ChatActions = {
    chat,
    menu: (m) => (selected === null ? setOverlay({ type: "menu", message: m }) : undefined),
    toggle: (m) =>
      setSelected((s) => {
        if (s === null) {
          return s;
        }
        const next = new Set(s);
        if (!next.delete(m.id)) {
          next.add(m.id);
        }
        return next;
      }),
    selecting: selected !== null,
    save,
  };

  return (
    <View
      style={{ background: theme.card }}
      layout={{ flex: 1, paddingBottom: insets.bottom + keyboard }}
    >
      {selected === null ? (
        header
      ) : (
        <SelectionBar
          count={picked.length}
          onCopy={() => {
            device.copy(
              picked
                .flatMap((m) => {
                  const text = copyText(m, author(m), hideAfterZero);
                  return text === null ? [] : [text];
                })
                .join("\n")
            );
            setSelected(null);
          }}
          onForward={() => {
            forward(picked);
            setSelected(null);
          }}
          onClear={() => setSelected(null)}
        />
      )}
      <ChatContext.Provider value={actions}>
        {messages.length === 0 && !older ? (
          <View
            style={{ background: theme.canvas }}
            layout={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}
          >
            <Text fontSize={16} color={theme.secondary} textAlign="center">
              {`Say hello to ${name}.`}
            </Text>
          </View>
        ) : (
          <List
            dataSource={source}
            renderers={renderers}
            anchorItem={
              last === undefined ? undefined : { type: "message", key: last.id, alignment: 1 }
            }
            contentPadding={{ top: 8, bottom: 8 }}
            style={{ background: theme.canvas }}
            layout={{ flex: 1 }}
          />
        )}
      </ChatContext.Provider>
      <Separator />
      <Composer
        key={chatKey}
        chat={chat}
        draft={draft}
        onAttach={() => setOverlay({ type: "attach" })}
      />
      {overlay?.type === "menu" && (
        <Sheet
          title={preview(overlay.message, hideAfterZero)}
          items={menuItems(overlay.message)}
          close={close}
        />
      )}
      {overlay?.type === "info" && (
        <Sheet title="Message info" items={[]} close={close}>
          <InfoRows message={overlay.message} />
        </Sheet>
      )}
      {overlay?.type === "attach" && (
        <Sheet items={chat.files ? attachItems : attachItems.slice(2)} close={close} />
      )}
      {overlay?.type === "notice" && <Sheet title={overlay.text} items={[]} close={close} />}
    </View>
  );
}

export function ChatScreen({ route }: ScreenProps<"Chat">) {
  const { publicKey } = route.params;
  const session = useSession();
  const navigation = useAppNavigation();
  const contact = useSessionState().contacts.find((c) => c.publicKey === publicKey);
  const chat = session.chat(publicKey);
  const name = contact === undefined ? "" : title(contact);
  useEffect(() => {
    if (contact === undefined) {
      navigation.goBack();
    }
  }, [navigation, contact]);
  if (chat === undefined || contact === undefined) {
    return null;
  }
  return (
    <ChatView
      chat={chat}
      chatKey={publicKey}
      name={name}
      draft={contact.draft}
      header={<FriendBar contact={contact} />}
      group={undefined}
      hideAfterZero={contact.hideAfterZero}
    />
  );
}

export function GroupScreen({ route }: ScreenProps<"Group">) {
  const { chatId } = route.params;
  const session = useSession();
  const navigation = useAppNavigation();
  const group = useSessionState().groups.find((g) => g.chatId === chatId);
  const chat = session.groupChat(chatId);
  const name = group === undefined ? "" : groupTitle(group);
  useEffect(() => {
    if (group === undefined) {
      navigation.goBack();
    }
  }, [navigation, group]);
  if (chat === undefined || group === undefined) {
    return null;
  }
  return (
    <ChatView
      chat={chat}
      chatKey={chatId}
      name={name}
      draft={group.draft}
      header={<GroupBar group={group} />}
      group={group}
      hideAfterZero={false}
    />
  );
}
