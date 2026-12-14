import type { Connection, UserStatus } from "js-toxcore-c";

import type { CallState } from "./calls.ts";
import { duration, type Device, type GroupContact } from "./model.ts";

/** Format a message time: the time of day for today, else the date. */
export function shortTime(time: number, now: number = Date.now()): string {
  const date = new Date(time);
  if (date.toDateString() === new Date(now).toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/**
 * Describe a device, like "JS Tox on Pixel 9, Android 16". Until the device
 * says what it is, we show its name.
 */
export function deviceText(d: Device): string {
  if (d.info === null || d.info.app === "") {
    return d.name || `Device ${d.key.slice(0, 8)}`;
  }
  const on = d.info.host === "" ? d.info.app : `${d.info.app} on ${d.info.host}`;
  return d.info.os === "" ? on : `${on}, ${d.info.os}`;
}

/** Say whether a device is online, or when it last was, if we know. */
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

/** Count the people in a group. We don't know them until we're in. */
export function peopleHere(group: GroupContact): string {
  if (!group.joined) {
    return "Connecting…";
  }
  return group.peers.length === 0 ? "Nobody else here" : `${group.peers.length + 1} here`;
}

/** Split a key into groups of four, to read it out. */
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

/** Get the presence text of a friend: offline, or the user status. */
export function presenceName(connection: Connection, status: UserStatus): string {
  return connection === "NONE" ? "Offline" : statusNames[status];
}

/** Get the start of the day of a time, in ms. */
function dayOf(time: number): number {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Whether two times are on the same day. */
export function sameDay(a: number, b: number): boolean {
  return dayOf(a) === dayOf(b);
}

const WEEK = 7;

/**
 * Get the heading over a day's messages: Today, Yesterday, the weekday within
 * a week, the month and day this year, else the whole date.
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

/** Format the time of day, like 18:30. */
export function clock(time: number): string {
  return new Date(time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Format a day and time, for message info. */
export function dayAndTime(time: number): string {
  return `${dayHeading(time)}, ${clock(time)}`;
}

const UNITS = ["bytes", "KB", "MB", "GB", "TB"];

/** Format a file size, like 12 KB or 3.4 MB. */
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
