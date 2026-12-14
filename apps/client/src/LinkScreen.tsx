import { PairingLink } from "js-toxcore-c/sync";
import { Text } from "nitro-ui-renderer";
import { useState } from "react";

import { useProfiles } from "./context.ts";
import { useTheme } from "./theme.ts";
import { Button, Field, Page } from "./ui.tsx";

/** Screen for linking this device to an existing account hosted on another device. */
export function LinkScreen() {
  const theme = useTheme();
  const profiles = useProfiles();
  const [text, setText] = useState("");
  const link = PairingLink.parse(text);
  return (
    <Page title="Link to a home">
      <Text fontSize={15} color={theme.secondary}>
        This device becomes one more device of an account that runs on another device, its home. The
        home makes a pairing link for each new device.
      </Text>
      <Field label="Pairing link" placeholder="tox:…?pair=…" multiline onChange={setText} />
      {text.trim() !== "" && link === null && (
        <Text fontSize={15} color={theme.danger}>
          That's not a pairing link.
        </Text>
      )}
      <Button
        title="Link"
        onPress={() => link !== null && profiles.link(link)}
        disabled={link === null}
      />
    </Page>
  );
}
