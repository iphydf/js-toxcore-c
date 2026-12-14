import { MAX_NAME_LENGTH, MAX_STATUS_MESSAGE_LENGTH, type UserStatus } from "js-toxcore-c";
import { passEncrypt } from "js-toxcore-c/toxencryptsave";
import { Text, View } from "nitro-ui-renderer";
import { useState, useSyncExternalStore } from "react";

import { useAppNavigation, useProfiles, useSession, useSessionState } from "./context.ts";
import { device } from "./device.ts";
import { connectionName, spaced, statusName } from "./format.ts";
import { pickAvatar } from "./picture.ts";
import type { Linked, SessionState } from "./session.ts";
import { useTheme } from "./theme.ts";
import { Avatar, Button, Field, Page, QrImage, Row, Section, Sheet } from "./ui.tsx";

function linkState(linked: Linked): string {
  if (linked.code !== null) {
    return "Waiting for the home to take this device";
  }
  return linked.connected ? "In sync with the home" : "The home is offline";
}

const statuses: readonly UserStatus[] = ["NONE", "AWAY", "BUSY"];

/** Format the device count summary for the Devices row. */
function devicesLine(state: SessionState): string {
  const devices = state.linked?.devices ?? state.home?.devices ?? [];
  // We are always included in the device list. Fewer than 2 entries means we do not have any other linked devices.
  return devices.length < 2 ? "Use this profile on more devices" : `${devices.length} devices`;
}

export function ProfileScreen() {
  const theme = useTheme();
  const session = useSession();
  const state = useSessionState();
  const profiles = useProfiles();
  const { ids, active } = useSyncExternalStore(profiles.subscribe, profiles.snapshot);
  const navigation = useAppNavigation();
  const [name, setName] = useState(state.name);
  const [statusMessage, setStatusMessage] = useState(state.statusMessage);
  const [showQr, setShowQr] = useState(false);
  const [password, setPassword] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [note, setNote] = useState<string>();
  const changed = name !== state.name || statusMessage !== state.statusMessage;
  const save = () => {
    if (name !== state.name) {
      session.setName(name);
    }
    if (statusMessage !== state.statusMessage) {
      session.setStatusMessage(statusMessage);
    }
  };
  const exportFile = () => {
    const data = session.savedata();
    if (data === null) {
      return;
    }
    const file = password === "" ? data : passEncrypt(data, password);
    const name = `${(state.name || "profile").replace(/[^\w.-]+/g, "_")}.tox`;
    const path = `${device.filesDir}/export/${name}`;
    const handle = device.openWrite(path);
    device.write(handle, 0, file.slice().buffer as ArrayBuffer);
    device.close(handle);
    setNote(`Saved in Downloads as ${device.saveToDownloads(path, name)}`);
    device.remove(path);
  };
  return (
    <Page
      title="Profile"
      over={
        deleting && (
          <Sheet
            title={
              state.linked === null
                ? "Its friends can't reach this Tox ID again. Its chats go too."
                : "It loses access to this account and its chats."
            }
            items={[{ title: "Delete", danger: true, onPress: () => profiles.remove(active) }]}
            close={() => setDeleting(false)}
          />
        )
      }
    >
      <View layout={{ alignItems: "center", gap: 8 }}>
        <Avatar
          name={state.name || "?"}
          publicKey={state.address}
          size={96}
          picture={state.avatar}
        />
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Button
            title={state.avatar === undefined ? "Add a picture" : "Change picture"}
            kind="plain"
            onPress={() => {
              void pickAvatar().then((png) => {
                if (png !== null) {
                  session.setAvatar(png);
                }
              });
            }}
          />
          {state.avatar !== undefined && (
            <Button title="Remove" kind="plain" onPress={() => session.setAvatar(null)} />
          )}
        </View>
        <Text fontSize={15} color={theme.secondary}>
          {state.linked === null ? connectionName(state.connection) : linkState(state.linked)}
        </Text>
      </View>
      <Section title="Name and status">
        <Field
          label="Name"
          defaultValue={state.name}
          placeholder="What friends see"
          limit={MAX_NAME_LENGTH}
          onChange={setName}
        />
        <Field
          label="Status message"
          defaultValue={state.statusMessage}
          placeholder="What you're up to"
          limit={MAX_STATUS_MESSAGE_LENGTH}
          onChange={setStatusMessage}
        />
        <Button title="Save" onPress={save} disabled={!changed} />
        <View layout={{ flexDirection: "row", gap: 8 }}>
          {statuses.map((status) => (
            <View key={status} layout={{ flex: 1 }}>
              <Button
                title={statusName(status)}
                kind={status === state.status ? "filled" : "plain"}
                onPress={() => session.setStatus(status)}
              />
            </View>
          ))}
        </View>
      </Section>
      <Section title="My Tox ID">
        <Text fontSize={15} color={theme.text}>
          {spaced(state.address)}
        </Text>
        <Text fontSize={13} color={theme.secondary}>
          Friends add you with this. It's safe to share.
        </Text>
        {showQr && (
          <View layout={{ alignItems: "center" }}>
            <QrImage text={`tox:${state.address}`} size={240} />
          </View>
        )}
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <View layout={{ flex: 1 }}>
            <Button
              title={showQr ? "Hide QR" : "QR code"}
              kind="plain"
              onPress={() => setShowQr(!showQr)}
            />
          </View>
          <View layout={{ flex: 1 }}>
            <Button title="Copy" kind="plain" onPress={() => device.copy(state.address)} />
          </View>
          <View layout={{ flex: 1 }}>
            <Button
              title="Share"
              kind="plain"
              onPress={() => device.share(`tox:${state.address}`)}
            />
          </View>
        </View>
      </Section>
      <Section>
        <Row
          title="Devices"
          detail={devicesLine(state)}
          onPress={() => navigation.push("Devices")}
        />
      </Section>
      {state.linked === null && (
        <Section title="Back up">
          <Text fontSize={15} color={theme.secondary}>
            Anyone with the file can be you. A password encrypts it.
          </Text>
          <Field label="Password (optional)" onChange={setPassword} />
          <Button title="Export as .tox" kind="plain" onPress={exportFile} />
          {note !== undefined && (
            <Text fontSize={15} color={theme.secondary}>
              {note}
            </Text>
          )}
        </Section>
      )}
      {ids.length > 1 && (
        <Button title="Delete this profile" kind="danger" onPress={() => setDeleting(true)} />
      )}
    </Page>
  );
}
