import { ToxError } from "js-toxcore-c";
import { isDataEncrypted, passDecrypt } from "js-toxcore-c/toxencryptsave";
import { Text, View } from "nitro-ui-renderer";
import { useState, useSyncExternalStore } from "react";

import { useAppNavigation, useProfiles } from "./context.ts";
import { device } from "./device.ts";
import checkIcon from "./icons/check.svg";
import { useTheme } from "./theme.ts";
import { Avatar, Button, Field, Icon, Page, Section, presenceColor, useTap } from "./ui.tsx";

function ProfileRow({ id, shown }: { id: string; shown: boolean }) {
  const theme = useTheme();
  const profiles = useProfiles();
  const session = profiles.session(id);
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const tap = useTap(() => profiles.activate(id));
  return (
    <View
      gestureRecognizers={tap}
      layout={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 48 }}
    >
      <Avatar
        name={state.name || "?"}
        publicKey={state.address}
        size={40}
        picture={state.avatar}
        presence={presenceColor(theme, state.connection, state.status)}
      />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.text} numberOfLines={1}>
          {state.name || "No name"}
        </Text>
        <Text fontSize={13} color={theme.secondary}>
          {state.linked === null ? "On this device" : "Linked to a home"}
        </Text>
      </View>
      {shown && <Icon image={checkIcon} color={theme.accent} />}
    </View>
  );
}

/** Screen for switching between profiles, creating new ones, or importing a `.tox` file. */
export function ProfilesScreen() {
  const theme = useTheme();
  const profiles = useProfiles();
  const navigation = useAppNavigation();
  const { ids, active } = useSyncExternalStore(profiles.subscribe, profiles.snapshot);
  /** This holds the bytes of an encrypted `.tox` file until the user enters its password. */
  const [importing, setImporting] = useState<Uint8Array | null>(null);
  const [password, setPassword] = useState("");
  const [wrong, setWrong] = useState(false);
  const open = (data: Uint8Array) => {
    try {
      profiles.create(isDataEncrypted(data) ? passDecrypt(data, password) : data);
      setImporting(null);
    } catch (e) {
      if (!(e instanceof ToxError)) {
        throw e;
      }
      setWrong(true);
    }
  };
  const pick = () => {
    void device.pickFiles().then(([file]) => {
      if (file === undefined) {
        return;
      }
      const handle = device.openRead(file.uri);
      const data = new Uint8Array(device.read(handle, 0, file.size));
      device.close(handle);
      if (isDataEncrypted(data)) {
        setImporting(data);
      } else {
        open(data);
      }
    });
  };
  return (
    <Page title="Profiles">
      <Section>
        {ids.map((id) => (
          <ProfileRow key={id} id={id} shown={id === active} />
        ))}
      </Section>
      <Section title="Add a profile">
        <Button title="New profile" kind="plain" onPress={() => profiles.create()} />
        <Button title="Import a .tox file" kind="plain" onPress={pick} />
        {importing !== null && (
          <View layout={{ gap: 8 }}>
            <Field
              label="The file is encrypted: it opens with its password."
              onChange={(text) => {
                setPassword(text);
                setWrong(false);
              }}
            />
            {wrong && (
              <Text fontSize={15} color={theme.danger}>
                The password is wrong.
              </Text>
            )}
            <Button title="Open" onPress={() => open(importing)} />
          </View>
        )}
        <Button title="Link to a home" kind="plain" onPress={() => navigation.push("Link")} />
      </Section>
    </Page>
  );
}
