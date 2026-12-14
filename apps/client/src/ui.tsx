import type { Connection, UserStatus } from "js-toxcore-c";
import {
  Image,
  ScrollView,
  ScrollViewContent,
  TapGestureRecognizer,
  Text,
  TextInput,
  View,
  useKeyboardInset,
  useSafeAreaInsets,
  type TextInputEdit,
} from "nitro-ui-renderer";
import { ImageFactory, ImageLoader } from "nitro-ui-renderer/hybrids";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { CallState } from "./calls.ts";
import { useAppNavigation, useSessionState } from "./context.ts";
import { phaseText } from "./format.ts";
import arrowBackIcon from "./icons/arrow_back.svg";
import callIcon from "./icons/call.fill.svg";
import chevronRightIcon from "./icons/chevron_right.svg";
import closeIcon from "./icons/close.svg";
import { title } from "./model.ts";
import { encodeQr, qrPixels } from "./qr.ts";
import { byteLength } from "./text.ts";
import { avatarColor, useTheme, type Theme } from "./theme.ts";

/**
 * Return a stable tap gesture invoking the latest `onTap` callback across renders.
 */
export function useTap(onTap: () => void): TapGestureRecognizer[] {
  const latest = useRef(onTap);
  useLayoutEffect(() => {
    latest.current = onTap;
  });
  return useMemo(() => {
    const gesture = new TapGestureRecognizer();
    gesture.onTap = () => latest.current();
    return [gesture];
  }, []);
}

export type ButtonKind = "filled" | "plain" | "danger";

export function Button({
  title,
  onPress,
  kind = "filled",
  disabled = false,
}: {
  title: string;
  onPress: () => void;
  kind?: ButtonKind;
  disabled?: boolean;
}) {
  const theme = useTheme();
  const gestures = useTap(onPress);
  const filled = kind === "filled";
  const color = filled ? theme.onAccent : kind === "danger" ? theme.danger : theme.accent;
  return (
    <View
      gestureRecognizers={disabled ? undefined : gestures}
      style={{
        background: filled ? (disabled ? theme.offline : theme.accent) : undefined,
        cornerRadius: 10,
      }}
      layout={{ paddingHorizontal: 16, paddingVertical: 10 }}
    >
      <Text
        fontSize={16}
        fontWeight="semibold"
        textAlign="center"
        color={!filled && disabled ? theme.offline : color}
      >
        {title}
      </Text>
    </View>
  );
}

/**
 * Render an avatar (circular for users, rounded square for groups) showing
 * either a photo or the first initial. If `presence` is provided, we draw a
 * coloured status dot at the bottom right.
 */
export function Avatar({
  presence,
  ...face
}: {
  name: string;
  publicKey: string;
  size?: number;
  group?: boolean;
  /** Local file path to the avatar image, if set. */
  picture?: string | undefined;
  presence?: string | undefined;
}) {
  const theme = useTheme();
  if (presence === undefined) {
    return <Face {...face} />;
  }
  const size = face.size ?? 44;
  const dot = Math.round(size * 0.3);
  return (
    <View layout={{ width: size, height: size }}>
      <Face {...face} />
      <View
        style={{ background: theme.card, cornerRadius: dot / 2 + 2 }}
        layout={{ position: "absolute", right: -2, bottom: -2, padding: 2 }}
      >
        <Dot color={presence} size={dot} />
      </View>
    </View>
  );
}

function Face({
  name,
  publicKey,
  size = 44,
  group = false,
  picture,
}: {
  name: string;
  publicKey: string;
  size?: number;
  group?: boolean;
  picture?: string | undefined;
}) {
  const loader = useMemo(
    () =>
      picture === undefined
        ? undefined
        : new ImageLoader(() => ImageFactory.loadFromFileAsync(picture)),
    [picture]
  );
  if (loader !== undefined) {
    return (
      <Image
        image={loader}
        resizeMode="cover"
        style={{ cornerRadius: group ? size * 0.3 : size / 2 }}
        layout={{ width: size, height: size }}
      />
    );
  }
  const letter = Array.from(name.trim())[0]?.toUpperCase() ?? "?";
  return (
    <View
      style={{ background: avatarColor(publicKey), cornerRadius: group ? size * 0.3 : size / 2 }}
      layout={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
    >
      <Text fontSize={size * 0.45} fontWeight="semibold" color="#ffffff">
        {letter}
      </Text>
    </View>
  );
}

/** Return the presence dot colour for the given connection and user status. */
export function presenceColor(theme: Theme, connection: Connection, status: UserStatus): string {
  if (connection === "NONE") {
    return theme.offline;
  }
  return status === "AWAY" ? theme.away : status === "BUSY" ? theme.busy : theme.online;
}

export function Dot({ color, size = 10 }: { color: string; size?: number }) {
  return (
    <View
      style={{ background: color, cornerRadius: size / 2 }}
      layout={{ width: size, height: size }}
    />
  );
}

/** Boolean toggle row with a title and description. */
export function Toggle({
  title,
  detail,
  value,
  onChange,
}: {
  title: string;
  detail: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  const theme = useTheme();
  const tap = useTap(() => onChange(!value));
  return (
    <View
      gestureRecognizers={tap}
      layout={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.text}>
          {title}
        </Text>
        <Text fontSize={13} color={theme.secondary}>
          {detail}
        </Text>
      </View>
      <View
        style={{ background: value ? theme.online : theme.border, cornerRadius: 14 }}
        layout={{
          width: 48,
          height: 28,
          padding: 3,
          flexShrink: 0,
          alignItems: value ? "flex-end" : "flex-start",
        }}
      >
        <View
          style={{ background: "#ffffff", cornerRadius: 11 }}
          layout={{ width: 22, height: 22 }}
        />
      </View>
    </View>
  );
}

/** Small pill badge (e.g. for unread message counts). */
export function Badge({ text, color }: { text: string; color: string }) {
  return (
    <View
      style={{ background: color, cornerRadius: 10 }}
      layout={{ paddingHorizontal: 7, paddingVertical: 1, minWidth: 20, alignItems: "center" }}
    >
      <Text fontSize={13} fontWeight="semibold" color="#ffffff">
        {text}
      </Text>
    </View>
  );
}

/** Render a labelled text field limited to `limit` bytes. */
export function Field({
  label,
  defaultValue,
  placeholder,
  limit,
  multiline = false,
  onChange,
}: {
  label: string;
  defaultValue?: string;
  placeholder?: string;
  limit?: number;
  multiline?: boolean;
  onChange: (text: string) => void;
}) {
  const theme = useTheme();
  const fits = (edit: TextInputEdit) =>
    limit === undefined || byteLength(edit.proposedText) <= limit ? edit.proposedText : edit.text;
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
        {label}
      </Text>
      <TextInput
        multiline={multiline}
        defaultValue={defaultValue}
        placeholder={placeholder}
        onBeforeTextChange={fits}
        onTextChanged={(change) => onChange(change.text)}
        style={{ background: theme.field, cornerRadius: 10 }}
        layout={{ paddingHorizontal: 12, paddingVertical: 10, height: multiline ? 96 : 44 }}
      />
    </View>
  );
}

/** Estimated line height (in points) used to size read-only text fields. */
const LINE_HEIGHT = 25;
const FIELD_PADDING = 10;

/** Read-only text field allowing the user to select and copy text (e.g. a Tox ID). */
export function SelectableText({ text, lines = 3 }: { text: string; lines?: number }) {
  const theme = useTheme();
  return (
    <TextInput
      key={text}
      multiline
      defaultValue={text}
      onBeforeTextChange={(edit) => edit.text}
      style={{ background: theme.field, cornerRadius: 10 }}
      layout={{
        paddingHorizontal: 12,
        paddingVertical: FIELD_PADDING,
        height: 2 * FIELD_PADDING + lines * LINE_HEIGHT,
      }}
    />
  );
}

/**
 * If `onBack` is defined, intercept the Android back button and call it
 * instead of leaving the screen (e.g. to close a sheet).
 */
export function useBack(onBack: (() => void) | undefined): void {
  const navigation = useAppNavigation();
  const latest = useRef(onBack);
  useLayoutEffect(() => {
    latest.current = onBack;
  });
  const active = onBack !== undefined;
  useLayoutEffect(() => {
    if (!active) {
      return undefined;
    }
    navigation.setOptions({ onAndroidBackPress: () => latest.current?.() });
    return () => navigation.setOptions({ onAndroidBackPress: undefined });
  }, [navigation, active]);
}

/** Action item displayed inside a `Sheet`. */
export interface SheetItem {
  readonly title: string;
  readonly onPress: () => void;
  readonly danger?: boolean;
}

function SheetRow({ item, close }: { item: SheetItem; close: () => void }) {
  const theme = useTheme();
  const tap = useTap(() => {
    close();
    item.onPress();
  });
  return (
    <Text
      gestureRecognizers={tap}
      fontSize={17}
      color={item.danger === true ? theme.danger : theme.text}
      layout={{ paddingHorizontal: 20, paddingVertical: 14 }}
    >
      {item.title}
    </Text>
  );
}

/**
 * Bottom action sheet overlay. Tapping an item or the dimmed backdrop closes
 * the sheet; any optional `children` are rendered above the action items.
 */
export function Sheet({
  items,
  close,
  title,
  children,
}: {
  items: readonly SheetItem[];
  close: () => void;
  title?: string;
  children?: ReactNode;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const outside = useTap(close);
  useBack(close);
  return (
    <View layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
      <View gestureRecognizers={outside} style={{ background: "#00000066" }} layout={{ flex: 1 }} />
      <View
        style={{ background: theme.card, cornerRadius: 16 }}
        layout={{ paddingTop: 8, paddingBottom: insets.bottom + 8 }}
      >
        {title !== undefined && (
          <Text
            fontSize={14}
            fontWeight="semibold"
            color={theme.secondary}
            numberOfLines={2}
            layout={{ paddingHorizontal: 20, paddingVertical: 10 }}
          >
            {title}
          </Text>
        )}
        {children}
        {items.map((item) => (
          <SheetRow key={item.title} item={item} close={close} />
        ))}
      </View>
    </View>
  );
}

/** Render a navigable row with a title and optional subtitle. */
export function Row({
  title,
  detail,
  onPress,
  danger = false,
  next = false,
}: {
  title: string;
  detail?: string;
  onPress: () => void;
  danger?: boolean;
  /** If true, show a right chevron to indicate this row opens another screen. */
  next?: boolean;
}) {
  const theme = useTheme();
  const tap = useTap(onPress);
  return (
    <View
      gestureRecognizers={tap}
      layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 10 }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={danger ? theme.danger : theme.text}>
          {title}
        </Text>
        {detail !== undefined && detail !== "" && (
          <Text fontSize={13} color={theme.secondary}>
            {detail}
          </Text>
        )}
      </View>
      {next && <Icon image={chevronRightIcon} color={theme.secondary} />}
    </View>
  );
}

/** Grouped card container with an optional section heading. */
export function Section({
  title,
  gap = 12,
  children,
}: {
  title?: string;
  gap?: number;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6 }}>
      {title !== undefined && (
        <Text
          fontSize={13}
          fontWeight="semibold"
          color={theme.secondary}
          layout={{ paddingHorizontal: 4 }}
        >
          {title}
        </Text>
      )}
      <View
        style={{ background: theme.card, cornerRadius: 16 }}
        layout={{ paddingHorizontal: 16, paddingVertical: 12, gap }}
      >
        {children}
      </View>
    </View>
  );
}

/** Render a square QR code for `text` at `size` x `size` points. */
export function QrImage({ text, size }: { text: string; size: number }) {
  const image = useMemo(() => {
    const { width, pixels } = qrPixels(encodeQr(text), 4);
    return ImageFactory.loadFromRawPixelData({
      buffer: pixels.buffer as ArrayBuffer,
      width,
      height: width,
      pixelFormat: "RGBA",
    });
  }, [text]);
  return <Image image={image} resizeMode="contain" layout={{ width: size, height: size }} />;
}

/** Render an SVG icon tinted with `color`. It defaults to the theme text colour if none is provided. */
export function Icon({
  image,
  size = 24,
  color,
}: {
  image: ImageLoader;
  size?: number;
  color?: string;
}) {
  const theme = useTheme();
  return (
    <Image
      image={image}
      resizeMode="contain"
      style={{ tintColor: color ?? theme.text }}
      layout={{ width: size, height: size, flexShrink: 0 }}
    />
  );
}

/** Minimum tap target size (in points) for icon buttons. */
const TARGET = 48;

/** Icon-only button descriptor used in `AppBar` and toolbars. */
export interface Action {
  readonly icon: ImageLoader;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}

export function IconButton({
  icon,
  onPress,
  disabled = false,
  color,
}: Action & { color?: string }) {
  const theme = useTheme();
  const tap = useTap(onPress);
  return (
    <View
      gestureRecognizers={disabled ? undefined : tap}
      layout={{
        width: TARGET,
        height: TARGET,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Icon image={icon} color={disabled ? theme.offline : color} />
    </View>
  );
}

/** Get the current timestamp in ms, updating every second while `running` is true. */
export function useSeconds(running: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) {
      return undefined;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

/** Top banner shown on non-call screens that lets the user return to an active call. */
function CallBar({ call }: { call: CallState }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useAppNavigation();
  const { contacts } = useSessionState();
  const now = useSeconds(call.phase === "active");
  const tap = useTap(() => navigation.navigate("Call"));
  const contact = contacts.find((c) => c.publicKey === call.key);
  const name = contact === undefined ? `${call.key.slice(0, 12)}…` : title(contact);
  return (
    <View
      gestureRecognizers={tap}
      style={{ background: theme.online }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingTop: insets.top + 6,
        paddingBottom: 6,
        paddingHorizontal: 16,
      }}
    >
      <Icon image={callIcon} size={18} color="#ffffff" />
      <Text fontSize={14} color="#ffffff" numberOfLines={1} layout={{ flex: 1 }}>
        {`${name} · ${phaseText(call, now)}`}
      </Text>
      <Text fontSize={14} fontWeight="semibold" color="#ffffff" layout={{ flexShrink: 0 }}>
        Back to the call
      </Text>
    </View>
  );
}

/**
 * Top navigation bar with an optional back or close button, `leading` element,
 * title, and action buttons. If a call is active, we also show a banner above
 * the bar to return to the call screen.
 */
export function AppBar({
  title,
  titleColor,
  subtitle,
  subtitleColor,
  leading,
  onTitlePress,
  actions = [],
  back = true,
  close,
}: {
  title: string;
  titleColor?: string;
  subtitle?: string | undefined;
  subtitleColor?: string | undefined;
  leading?: ReactNode;
  onTitlePress?: () => void;
  actions?: readonly Action[];
  back?: boolean;
  /** If provided, show a close button instead of Back to exit a mode (e.g. selection). */
  close?: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useAppNavigation();
  const { call } = useSessionState();
  const tap = useTap(() => onTitlePress?.());
  const calling = call !== null && call.phase !== "elsewhere";
  const first: Action | undefined =
    close !== undefined
      ? { icon: closeIcon, onPress: close }
      : back
        ? { icon: arrowBackIcon, onPress: () => navigation.goBack() }
        : undefined;
  return (
    <View style={{ background: theme.card }} layout={{ paddingTop: calling ? 0 : insets.top }}>
      {calling && <CallBar call={call} />}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          height: 64,
          paddingLeft: first === undefined ? 16 : 4,
          paddingRight: 4,
        }}
      >
        {first !== undefined && <IconButton {...first} />}
        <View
          gestureRecognizers={onTitlePress === undefined ? undefined : tap}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            alignSelf: "stretch",
            gap: 12,
            paddingLeft: first === undefined ? 0 : 4,
          }}
        >
          {leading}
          <View layout={{ flex: 1, gap: 1 }}>
            <Text
              fontSize={subtitle === undefined ? 21 : 18}
              fontWeight="semibold"
              color={titleColor ?? theme.text}
              numberOfLines={1}
            >
              {title}
            </Text>
            {subtitle !== undefined && (
              <Text fontSize={14} color={subtitleColor ?? theme.secondary} numberOfLines={1}>
                {subtitle}
              </Text>
            )}
          </View>
        </View>
        {actions.map((action, i) => (
          <IconButton key={i} {...action} />
        ))}
      </View>
      <View style={{ background: theme.border }} layout={{ height: 1 }} />
    </View>
  );
}

/** Standard scrollable screen layout under an `AppBar`. If `over` is provided, it renders above all page content (e.g. for sheets). */
export function Page({
  title,
  actions,
  children,
  over,
  padding = 16,
  gap = 20,
}: {
  title: string;
  actions?: readonly Action[];
  children: ReactNode;
  over?: ReactNode;
  padding?: number;
  gap?: number;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  return (
    <View style={{ background: theme.canvas }} layout={{ flex: 1 }}>
      <AppBar title={title} actions={actions} />
      <ScrollView layout={{ flex: 1 }}>
        <ScrollViewContent layout={{ padding, paddingBottom: insets.bottom + keyboard + 16, gap }}>
          {children}
        </ScrollViewContent>
      </ScrollView>
      {over}
    </View>
  );
}
