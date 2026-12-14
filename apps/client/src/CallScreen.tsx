import { Image, Text, View, useSafeAreaInsets } from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";
import { useState, useSyncExternalStore } from "react";

import { useSession, useSessionState } from "./context.ts";
import { phaseText } from "./format.ts";
import bluetoothIcon from "./icons/bluetooth.svg";
import callIcon from "./icons/call.fill.svg";
import callEndIcon from "./icons/call_end.fill.svg";
import cameraswitchIcon from "./icons/cameraswitch.svg";
import headphonesIcon from "./icons/headphones.svg";
import micIcon from "./icons/mic.svg";
import micOffIcon from "./icons/mic_off.svg";
import phoneInTalkIcon from "./icons/phone_in_talk.svg";
import videocamIcon from "./icons/videocam.fill.svg";
import videocamOffIcon from "./icons/videocam_off.svg";
import volumeUpIcon from "./icons/volume_up.svg";
import { outputs, setOutput, videos } from "./media.ts";
import { title, type CallState } from "./session.ts";
import { Avatar, Icon, useSeconds, useTap } from "./ui.tsx";

/** The name and icon of each way to hear the call. */
const OUTPUTS: Record<string, { name: string; icon: ImageLoader }> = {
  earpiece: { name: "Phone", icon: phoneInTalkIcon },
  speaker: { name: "Speaker", icon: volumeUpIcon },
  wired: { name: "Headset", icon: headphonesIcon },
  bluetooth: { name: "Bluetooth", icon: bluetoothIcon },
};

const BACKGROUND = "#101014";
const RED = "#ff3b30";
const GREEN = "#34c759";
/** Behind a button that is off. */
const DIM = "#ffffff33";
/** The size of the round buttons. */
const BUTTON = 64;

/**
 * Show a round button with its label under it. A button for something that's
 * on is lit.
 */
function CallButton({
  icon,
  label,
  color = DIM,
  lit = false,
  onPress,
}: {
  icon: ImageLoader;
  label: string;
  color?: string;
  lit?: boolean;
  onPress: () => void;
}) {
  const tap = useTap(onPress);
  return (
    <View gestureRecognizers={tap} layout={{ alignItems: "center", gap: 8, width: 80 }}>
      <View
        style={{ background: lit ? "#ffffff" : color, cornerRadius: BUTTON / 2 }}
        layout={{ width: BUTTON, height: BUTTON, alignItems: "center", justifyContent: "center" }}
      >
        <Icon image={icon} size={30} color={lit ? "#1c1c1e" : "#ffffff"} />
      </View>
      <Text fontSize={13} color="#ffffff" textAlign="center" numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

/**
 * The screen of a call on this device. The app leaves it when the call ends,
 * so it may show for a moment without one.
 */
export function CallScreen() {
  const { call } = useSessionState();
  return call === null || call.phase === "elsewhere" ? (
    <View style={{ background: BACKGROUND }} layout={{ flex: 1 }} />
  ) : (
    <CallView call={call} />
  );
}

function CallView({ call }: { call: CallState }) {
  const session = useSession();
  const insets = useSafeAreaInsets();
  const contact = useSessionState().contacts.find((c) => c.publicKey === call.key);
  const { theirs, ours } = useSyncExternalStore(videos.subscribe, videos.snapshot);
  const now = useSeconds(call.phase === "active");
  const [output, setShownOutput] = useState(() => outputs().current);
  const name = contact === undefined ? `${call.key.slice(0, 12)}…` : title(contact);
  const nextOutput = () => {
    const { current, all } = outputs();
    const next = all[(all.indexOf(current) + 1) % all.length];
    if (next !== undefined) {
      setOutput(next);
      setShownOutput(next);
    }
  };
  const ringing = call.phase === "ringing";
  const hear = OUTPUTS[output] ?? { name: output, icon: volumeUpIcon };
  const video = call.theirVideo && theirs !== null;
  return (
    <View style={{ background: BACKGROUND }} layout={{ flex: 1 }}>
      {video && (
        <Image
          image={theirs}
          resizeMode="contain"
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
      )}
      <View
        layout={{
          flex: 1,
          paddingTop: insets.top + 24,
          paddingBottom: insets.bottom + 32,
          paddingHorizontal: 16,
          justifyContent: "space-between",
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <View layout={{ flex: 1, alignItems: video ? "flex-start" : "center", gap: 6 }}>
            {!video && (
              <View layout={{ paddingTop: 48, paddingBottom: 16 }}>
                <Avatar name={name} publicKey={call.key} size={128} picture={contact?.avatar} />
              </View>
            )}
            <Text fontSize={28} fontWeight="semibold" color="#ffffff" numberOfLines={1}>
              {name}
            </Text>
            <Text fontSize={17} color="#c7c7cc">
              {phaseText(call, now)}
            </Text>
          </View>
          {call.camera && ours !== null && (
            <Image
              image={ours}
              resizeMode="cover"
              style={{ cornerRadius: 12 }}
              layout={{ width: 108, height: 144, flexShrink: 0 }}
            />
          )}
        </View>
        {ringing ? (
          <View layout={{ flexDirection: "row", justifyContent: "space-around" }}>
            <CallButton
              icon={callEndIcon}
              label="Decline"
              color={RED}
              onPress={() => session.hangUp()}
            />
            <CallButton
              icon={callIcon}
              label="Answer"
              color={GREEN}
              onPress={() => session.answerCall(false)}
            />
            {call.video && (
              <CallButton
                icon={videocamIcon}
                label="With video"
                color={GREEN}
                onPress={() => session.answerCall(true)}
              />
            )}
          </View>
        ) : (
          <View layout={{ gap: 24 }}>
            {call.phase === "active" && (
              <View layout={{ flexDirection: "row", justifyContent: "space-around" }}>
                <CallButton
                  icon={call.microphone ? micIcon : micOffIcon}
                  label={call.microphone ? "Mute" : "Muted"}
                  lit={!call.microphone}
                  onPress={() => session.setMicrophone(!call.microphone)}
                />
                <CallButton
                  icon={call.camera ? videocamIcon : videocamOffIcon}
                  label="Video"
                  lit={call.camera}
                  onPress={() => session.setCamera(!call.camera)}
                />
                {call.camera && (
                  <CallButton
                    icon={cameraswitchIcon}
                    label="Flip"
                    onPress={() => session.switchCamera()}
                  />
                )}
                <CallButton icon={hear.icon} label={hear.name} onPress={nextOutput} />
              </View>
            )}
            <View layout={{ alignItems: "center" }}>
              <CallButton
                icon={callEndIcon}
                label={call.phase === "active" ? "Hang up" : "Cancel"}
                color={RED}
                onPress={() => session.hangUp()}
              />
            </View>
          </View>
        )}
      </View>
    </View>
  );
}
