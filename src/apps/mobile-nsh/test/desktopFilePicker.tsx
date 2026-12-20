import { mount, signal, Text, View } from "nsh";
import { pickDesktopSelection } from "../src/mobileShell";

const state = signal("ready");

async function pick() {
  const id = crypto.randomUUID();
  let written = 0;
  let chunks = 0;
  let cancelled = false;
  let current = true;
  try {
    const name = await pickDesktopSelection(id, "file", async (selection, file, size, offset, bytes) => {
      if (id !== selection || offset !== written) throw new Error("wrong cursor");
      if (!bytes) {
        cancelled = true;
        return;
      }
      if (file === "stop.bin" && offset) throw new Error("simulated interruption");
      if (bytes.length > 1024 * 1024) throw new Error("oversized slice");
      if (offset === 0 && size > 0 && bytes[0] !== 17) throw new Error("bad first byte");
      written += bytes.length;
      if (written === size && size > 0 && bytes[bytes.length - 1] !== 91) throw new Error("bad last byte");
      chunks++;
      if (file === "stale.bin") current = false;
    }, () => current);
    state.set(name ? [name, written, chunks].join(" ") : "dismissed");
  } catch (error) {
    state.set((cancelled ? "cancelled " : "failed ") + String(error));
  }
}

async function pickNative(action: "send" | "stale" | "dismiss") {
  const id = crypto.randomUUID();
  let current = true;
  const name = await pickDesktopSelection(id, "file", async () => {
    throw new Error("native path must not transfer bytes through JS");
  }, () => current, async selection => {
    if (id !== selection) throw new Error("wrong selection");
    if (action === "stale") current = false;
    return action === "dismiss" ? null : "大文件.bin";
  });
  state.set(name || "dismissed");
}

mount(() => (
  <View>
    <View onPress={() => void pick()}><Text>Pick</Text></View>
    <View onPress={() => void pickNative("send")}><Text>Native</Text></View>
    <View onPress={() => void pickNative("stale")}><Text>Stale</Text></View>
    <View onPress={() => void pickNative("dismiss")}><Text>Dismiss</Text></View>
    <Text>{state()}</Text>
  </View>
));
