import { platform, signal, Video, WebView, type WebViewRef } from "nsh";
import { mediaMimeOf } from "../mediaFormats";
import { palette } from "../theme";

type MediaKind = "audio" | "video";

// The desktop Video adapters resolve data URLs as local paths. Give the system
// web engine workspace bytes in a Blob, independent of the workspace location.
function playerPage(kind: MediaKind): string {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>html,body{height:100%;margin:0;color-scheme:light dark}body{display:grid;place-items:center}video,audio{width:100%;max-height:100%}video{height:100%;object-fit:contain}</style>
<${kind} controls playsinline preload="metadata"></${kind}>
<script>
const player = document.querySelector('audio,video');
const chunks = [];
player.onerror = () => window.nsh.postMessage(player.error?.code === 4 ? 'unsupported' : 'failed');
window.addEventListener('message', event => {
  try {
    const message = JSON.parse(event.data);
    if (message.chunk) {
      const bytes = atob(message.chunk);
      chunks.push(Uint8Array.from(bytes, c => c.charCodeAt(0)));
      window.nsh.postMessage("next");
    } else if (message.mime) {
      player.src = URL.createObjectURL(new Blob(chunks, {type: message.mime}));
      chunks.length = 0;
    }
  } catch { window.nsh.postMessage('failed'); }
});
</script>`;
}

/** Mounted per open-file revision so closing or switching a tab stops playback. */
export function FileMediaPlayer(props: { kind: MediaKind; path: string; src: string; onError: (reason?: "unsupported") => void; blockInput?: boolean }) {
  const embedded = signal(["windows", "linux", "macos", "ios"].includes(platform.os));
  let frame: WebViewRef | undefined;
  const style = () => props.kind === "audio" ? { width: "100%" as const, height: 64 } : { flex: 1, minHeight: 0 };
  let offset = 0;
  function sendNext() {
    const src = props.src;
    // Let the page acknowledge each slice before sending another. Closing a
    // large file stops the transfer and leaves the UI thread free between slices.
    if (offset < src.length) {
      const chunk = src.slice(offset, offset + 128 * 1024);
      offset += chunk.length;
      frame?.postMessage(JSON.stringify({ chunk }));
    } else {
      frame?.postMessage(JSON.stringify({ mime: mediaMimeOf(props.path) }));
    }
  }
  return <If when={embedded()} else={
    <Video accessibilityLabel={`file-${props.kind}-player`} src={props.src} controls paused
      onError={() => platform.os === "web" ? props.onError() : embedded.set(true)} style={style()} />
  }>
    <WebView ref={ref => { frame = ref; }} testID="file-media-webview" accessibilityLabel={`file-${props.kind}-player`}
      html={playerPage(props.kind)} incognito javaScriptEnabled onLoad={() => {
        offset = props.src.indexOf(",") + 1;
        sendNext();
      }}
      onMessage={event => {
        if (event.data === "next") sendNext();
        if (event.data === "failed") props.onError();
        if (event.data === "unsupported") props.onError("unsupported");
      }} onError={() => props.onError()}
      style={{ ...style(), backgroundColor: palette().canvas, pointerEvents: props.blockInput ? "none" : "auto" }} />
  </If>;
}
