import { useColorScheme } from "nitro-ui-renderer";

export interface Theme {
  canvas: string;
  card: string;
  border: string;
  text: string;
  secondary: string;
  accent: string;
  onAccent: string;
  online: string;
  away: string;
  busy: string;
  offline: string;
  danger: string;
  outgoing: string;
  onOutgoing: string;
  incoming: string;
  field: string;
  /** Background colour for selected messages. */
  selection: string;
  /** Background colour for actionable cards (e.g. friend requests). */
  highlight: string;
}

const light: Theme = {
  canvas: "#f2f2f7",
  card: "#ffffff",
  border: "#d1d1d6",
  text: "#1c1c1e",
  secondary: "#6c6c70",
  accent: "#0a84ff",
  onAccent: "#ffffff",
  online: "#34c759",
  away: "#ff9f0a",
  busy: "#ff3b30",
  offline: "#8e8e93",
  danger: "#ff3b30",
  outgoing: "#0a84ff",
  onOutgoing: "#ffffff",
  incoming: "#e5e5ea",
  field: "#e9e9ee",
  selection: "#0a84ff33",
  highlight: "#0a84ff14",
};

const dark: Theme = {
  canvas: "#000000",
  card: "#1c1c1e",
  border: "#38383a",
  text: "#f2f2f7",
  secondary: "#98989f",
  accent: "#0a84ff",
  onAccent: "#ffffff",
  online: "#30d158",
  away: "#ff9f0a",
  busy: "#ff453a",
  offline: "#8e8e93",
  danger: "#ff453a",
  outgoing: "#0a84ff",
  onOutgoing: "#ffffff",
  incoming: "#2c2c2e",
  field: "#2c2c2e",
  selection: "#0a84ff44",
  highlight: "#0a84ff26",
};

/** Get the colour palette for the current light or dark scheme. */
export function useTheme(): Theme {
  return useColorScheme() === "dark" ? dark : light;
}

/** Default avatar background colours. We pick one deterministically using the public key. */
const avatarColors = [
  "#ff6b6b",
  "#f59f00",
  "#37b24d",
  "#1c7ed6",
  "#7048e8",
  "#d6336c",
  "#0ca678",
  "#e8590c",
];

export function avatarColor(publicKey: string): string {
  return avatarColors[parseInt(publicKey.slice(0, 2), 16) % avatarColors.length] ?? "#8e8e93";
}
