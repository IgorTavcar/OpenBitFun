import { Clipboard } from "nsh";
import { TextView } from "nsh/base";
import { tr } from "../i18n";
import { space } from "../theme";
import { STATIC_MARKDOWN_OPTIONS, createMarkdownCodeActions, createMarkdownStyles } from "../ui/markdown";
import { pushToast } from "../ui/overlays";
import { Button, ConfigSection } from "../ui/primitives";

// Documentation examples for the protocol implemented by services-integrations/web_tools.
const REQUEST = `POST <configured endpoint>
Content-Type: application/json
Accept: application/vnd.openbitfun.web-search.v1+json

{
  "query": "Rust async runtime",
  "maxResults": 10
}`;

const SUCCESS = `{
  "results": [
    {
      "title": "Rust Async Book",
      "url": "https://example.com/rust-async",
      "publishedAt": "2026-08-30T00:00:00Z",
      "author": "Example Author"
    }
  ]
}`;

const ERROR = `{
  "error": {
    "code": "rate_limited",
    "message": "try again later",
    "retryAfterSeconds": 30
  }
}`;

const ERROR_CODES = "invalid_request, authentication_failed, permission_denied, quota_exhausted, rate_limited, provider_unavailable, invalid_response";

function protocolMarkdown(): string {
  return [
    "OpenBitFun Search HTTP Protocol v1",
    `### ${tr("settings.webSearch.protocol.request.title")}`,
    tr("settings.webSearch.protocol.request.description"),
    `\`\`\`http\n${REQUEST}\n\`\`\``,
    `### ${tr("settings.webSearch.protocol.success.title")}`,
    tr("settings.webSearch.protocol.success.description"),
    `\`\`\`json\n${SUCCESS}\n\`\`\``,
    `### ${tr("settings.webSearch.protocol.error.title")}`,
    tr("settings.webSearch.protocol.error.description"),
    `\`\`\`json\n${ERROR}\n\`\`\``,
    `${tr("settings.webSearch.protocol.error.codes")} ${ERROR_CODES}`,
    `- ${tr("settings.webSearch.protocol.notes.resultHandling")}\n- ${tr("settings.webSearch.protocol.notes.transportLimits")}`,
  ].join("\n\n");
}

async function copyProtocol(): Promise<void> {
  try {
    await Clipboard.writeText([
      tr("settings.webSearch.protocol.title"),
      tr("settings.webSearch.protocol.description"),
      protocolMarkdown(),
    ].join("\n\n"));
    pushToast(tr("settings.webSearch.protocol.copied"), "success");
  } catch {
    pushToast(tr("settings.webSearch.protocol.copyFailed"), "danger");
  }
}

export function WebSearchProtocol() {
  return (
    <ConfigSection
      title={tr("settings.webSearch.protocol.title")}
      subtitle={tr("settings.webSearch.protocol.description")}
      bodyPadding={space.lg}
      extra={
        <Button
          label={tr("settings.webSearch.protocol.copy")}
          size="sm"
          variant="secondary"
          accessibilityLabel="search-copy-protocol"
          onPress={() => void copyProtocol()}
        />
      }
    >
      <TextView
        markdown={protocolMarkdown()}
        selectable={true}
        options={STATIC_MARKDOWN_OPTIONS}
        codeBlockActions={createMarkdownCodeActions()}
        styles={createMarkdownStyles({ baseFontSize: 14 })}
      />
    </ConfigSection>
  );
}
