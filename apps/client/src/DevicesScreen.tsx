import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useSession, useSessionState } from "./context.ts";
import { device } from "./device.ts";
import { deviceText, onlineText } from "./format.ts";
import closeIcon from "./icons/close.svg";
import type { Device } from "./session.ts";
import { useTheme } from "./theme.ts";
import { Button, IconButton, Page, QrImage, Section, Sheet } from "./ui.tsx";

function DeviceRow({ device: d, onRemove }: { device: Device; onRemove: () => void }) {
  const theme = useTheme();
  const role = d.self ? "This device" : d.home ? "Home" : "";
  const online = onlineText(d);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 48 }}>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.text} numberOfLines={1}>
          {deviceText(d)}
        </Text>
        {(role !== "" || online !== "") && (
          <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
            {[role, online].filter((s) => s !== "").join(" · ")}
          </Text>
        )}
      </View>
      {!d.self && !d.home && (
        <IconButton icon={closeIcon} onPress={onRemove} color={theme.secondary} />
      )}
    </View>
  );
}

/** Section displaying the one-time pairing QR code and link for a new device. */
function Pairing({ link }: { link: string }) {
  const theme = useTheme();
  return (
    <Section title="Pair a new device">
      <Text fontSize={15} color={theme.secondary}>
        On the new device, link to a home with this QR code or link. It works once, for 10 minutes.
      </Text>
      <View layout={{ alignItems: "center" }}>
        <QrImage text={link} size={240} />
      </View>
      <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
        {link}
      </Text>
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <Button title="Copy" kind="plain" onPress={() => device.copy(link)} />
        </View>
        <View layout={{ flex: 1 }}>
          <Button title="Share" kind="plain" onPress={() => device.share(link)} />
        </View>
      </View>
    </Section>
  );
}

/** Screen listing all devices linked to this account. It also lets a home device pair new ones. */
export function DevicesScreen() {
  const theme = useTheme();
  const session = useSession();
  const state = useSessionState();
  const [removing, setRemoving] = useState<Device | null>(null);
  const devices = state.linked?.devices ?? state.home?.devices ?? [];
  const pairing = state.home?.pairing ?? null;
  return (
    <Page
      title="Devices"
      over={
        removing !== null && (
          <Sheet
            title={`${deviceText(removing)} loses access to this account.`}
            items={[
              { title: "Remove", danger: true, onPress: () => session.removeDevice(removing.key) },
            ]}
            close={() => setRemoving(null)}
          />
        )
      }
    >
      {devices.length > 0 && (
        <Section>
          {devices.map((d) => (
            <DeviceRow key={d.key} device={d} onRemove={() => setRemoving(d)} />
          ))}
        </Section>
      )}
      {state.linked === null && pairing === null && (
        <>
          <Text fontSize={15} color={theme.secondary}>
            Use this profile on your other phones and computers too. This device stays its home: the
            others send and receive through it.
          </Text>
          <Button title="Add a device" onPress={() => session.addDevice()} />
        </>
      )}
      {pairing !== null && <Pairing link={pairing} />}
    </Page>
  );
}
