import type { Connection, UserStatus } from "js-toxcore-c";

import type { CallState } from "./calls.ts";
import { duration, type Device, type GroupContact } from "./model.ts";

/**
 * Format a timestamp for the chat list. This shows the time of day for today,
 * or a short date otherwise.
 */
export function shortTime(time: number, now: number = Date.now()): string {
  const date = new Date(time);
  if (date.toDateString() === new Date(now).toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/**
 * Format a human-readable device description (e.g. "JS Tox on Pixel 9, Android 16").
 * If we do not have device info yet, we use the stored name instead.
 */
export function deviceText(d: Device): string {
  if (d.info === null || d.info.app === "") {
    return d.name || `Device ${d.key.slice(0, 8)}`;
  }
  const on = d.info.host === "" ? d.info.app : `${d.info.app} on ${d.info.host}`;
  return d.info.os === "" ? on : `${on}, ${d.info.os}`;
}

/** Format online status for a device (or the last-seen time if we know it). */
export function onlineText(d: Device): string {
  if (d.online === true) {
    return "Online";
  }
  if (d.lastOnline !== null) {
    return `Last online ${shortTime(d.lastOnline)}`;
  }
  return d.online === false ? "Offline" : "";
}

/** Format call state or elapsed call duration. */
export function phaseText(call: CallState, now: number): string {
  switch (call.phase) {
    case "ringing":
      return call.video ? "Incoming video call" : "Incoming call";
    case "calling":
      return "Calling…";
    case "connecting":
      return "Connecting…";
    case "active":
      return duration(Math.max(0, Math.floor((now - call.since) / 1000)));
    case "elsewhere":
      return "On another device";
  }
}

/** Format the participant count for a group. We show "Connecting..." until we join. */
export function peopleHere(group: GroupContact): string {
  if (!group.joined) {
    return "Connecting…";
  }
  return group.peers.length === 0 ? "Nobody else here" : `${group.peers.length + 1} here`;
}

/** Group a hex key into 4-character chunks so it is easier to read aloud. */
export function spaced(key: string): string {
  return key.replace(/(.{4})(?!$)/g, "$1 ");
}

const connectionNames: Record<Connection, string> = {
  NONE: "Offline",
  TCP: "Online (TCP)",
  UDP: "Online (UDP)",
};

export function connectionName(connection: Connection): string {
  return connectionNames[connection];
}

const statusNames: Record<UserStatus, string> = {
  NONE: "Online",
  AWAY: "Away",
  BUSY: "Busy",
};

export function statusName(status: UserStatus): string {
  return statusNames[status];
}

/** Get the presence text for a friend ("Offline" or the current user status). */
export function presenceName(connection: Connection, status: UserStatus): string {
  return connection === "NONE" ? "Offline" : statusNames[status];
}

/** Get local midnight (in ms) for the given timestamp. */
function dayOf(time: number): number {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Return true if two timestamps fall on the same local calendar day. */
export function sameDay(a: number, b: number): boolean {
  return dayOf(a) === dayOf(b);
}

const WEEK = 7;

/**
 * Format a date separator heading for chat messages (Today, Yesterday, the
 * weekday within the past week, month and day for the current year, or the
 * full date otherwise).
 */
export function dayHeading(time: number, now: number = Date.now()): string {
  const days = Math.round((dayOf(now) - dayOf(time)) / 86_400_000);
  if (days === 0) {
    return "Today";
  }
  if (days === 1) {
    return "Yesterday";
  }
  const date = new Date(time);
  if (days > 0 && days < WEEK) {
    return date.toLocaleDateString(undefined, { weekday: "long" });
  }
  if (date.getFullYear() === new Date(now).getFullYear()) {
    return date.toLocaleDateString(undefined, { day: "numeric", month: "long" });
  }
  return date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

/** Format a local clock time (e.g. 18:30). */
export function clock(time: number): string {
  return new Date(time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Format both date and time for message metadata. This is used in the message info view. */
export function dayAndTime(time: number): string {
  return `${dayHeading(time)}, ${clock(time)}`;
}

const UNITS = ["bytes", "KB", "MB", "GB", "TB"];

/** Format a byte count using decimal units (e.g. 12 KB or 3.4 MB). */
export function fileSize(bytes: number): string {
  let size = bytes;
  let unit = 0;
  while (size >= 1000 && unit < UNITS.length - 1) {
    size /= 1000;
    unit++;
  }
  const shown = unit === 0 || size >= 10 ? Math.round(size) : Math.round(size * 10) / 10;
  return `${shown} ${UNITS[unit]}`;
}
