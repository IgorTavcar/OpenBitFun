import { cleanup, signal, View, WebView, type WebViewRef } from "nsh";
import { rendererAssets } from "../documentRenderers";
import { readRendererAsset } from "./documentRendererAssets";

const channel = "whiteboard-renderer";
const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data: blob:; img-src data: blob:; connect-src data: blob:; base-uri 'none'; form-action 'none'">
</head><body><div id="native-scene-renderer"></div></body></html>`;

interface Job {
  id: number;
  request: Record<string, unknown>;
  script: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
}
let nextId = 0;
let mounted = false;
const jobs = signal<Job[]>([]);

export async function renderWhiteboardScene(request: Record<string, unknown>): Promise<unknown> {
  const deadline = Date.now() + 60_000;
  const assets = rendererAssets();
  const asset = assets?.whiteboardScript;
  const mermaidAsset = assets?.mermaidScript;
  if (!mounted || !asset || !(await WebView.available())) {
    throw new Error("The native desktop whiteboard renderer is unavailable");
  }
  const scripts = await Promise.all(
    (mermaidAsset ? [mermaidAsset, asset] : [asset]).map(readRendererAsset),
  );
  const script = scripts.join("\n");
  if (!mounted) throw new Error("The native desktop whiteboard renderer closed");
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const remove = () => {
      clearTimeout(timer);
      jobs.set(jobs().filter(job => job.id !== id));
    };
    const timer = setTimeout(() => {
      remove();
      reject(new Error("The native desktop whiteboard renderer timed out"));
    }, Math.max(0, deadline - Date.now()));
    jobs.set([...jobs(), {
      id, script, request,
      resolve(value) { remove(); resolve(value); },
      reject(error) { remove(); reject(error); },
    }]);
  });
}

function DraftWebView(props: { job: Job }) {
  const job = props.job;
  let frame: WebViewRef | null = null;
  let injected = false;
  let sent = false;
  function receive(raw: string) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message?.channel !== channel) return;
    if (message.type === "ready" && !sent && frame) {
      sent = true;
      frame.postMessage(JSON.stringify({ channel, type: "render", id: job.id, request: job.request }));
    } else if (sent && message.id === job.id) {
      if (message.type === "result") job.resolve(message.result);
      if (message.type === "error") job.reject(new Error(String(message.error)));
    }
  }
  return (
    <WebView
      ref={node => { frame = node; }}
      html={html} incognito
      onLoad={event => {
        if (injected || !frame) return;
        if (event.url && !["about:blank", "about:srcdoc"].includes(event.url) && !event.url.startsWith("data:text/html")) return;
        injected = true;
        frame.injectJavaScript(job.script);
      }}
      onMessage={event => receive(event.data)}
      onError={() => job.reject(new Error("The native desktop whiteboard view failed to load"))}
      style={{ flex: 1 }}
    />
  );
}

/** Keep native views laid out for text measurement and PNG export while the sidebar is closed. */
export function WhiteboardRenderer() {
  mounted = true;
  cleanup(() => {
    mounted = false;
    for (const job of jobs()) job.reject(new Error("The native desktop whiteboard renderer closed"));
  });
  return (
    <View style={{ position: "absolute", left: -40000, top: 0, width: 1024, height: 768, pointerEvents: "none" }}>
      <Each of={jobs()} key={job => job.id}>
        {job => <View style={{ position: "absolute", left: 0, top: 0, width: 1024, height: 768 }}>
          <DraftWebView job={job()} />
        </View>}
      </Each>
    </View>
  );
}
