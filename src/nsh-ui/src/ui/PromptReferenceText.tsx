import { computed, Text, View, type TextProps } from "nsh";
import { codeSnippetLocation, type CodeSnippetContext } from "../codeSnippetReference";
import type { MermaidContext } from "../mermaidReference";
import { tr } from "../i18n";
import { hasPotentialPromptReference, promptReferenceParts, type PromptReference } from "../promptReferences";
import { parseSearchKey, searchHitColor, searchRegExp, splitSearchHits, type SearchSegment } from "../transcriptSearch";
import type { PullRequestContext } from "../pullRequestReference";
import { palette, radii, space, textStyle } from "../theme";
import { Icon, type IconName } from "./icons";
import { TooltipBubble } from "./primitives";

function promptReferenceIcon(kind: PromptReference["kind"]): IconName {
  switch (kind) {
    case "pull-request":
      return "git-pull-request";
    case "mcp":
      return "plug";
    case "skill":
      return "sparkles";
    case "workspace":
      return "folder-open";
    case "device":
      return "laptop";
    case "model":
      return "cpu";
    case "acp":
      return "agent";
    default:
      return "code";
  }
}

export function PromptReferenceCapsule(props: {
  reference: Pick<PromptReference, "kind" | "label" | "detail"> & { context?: CodeSnippetContext | MermaidContext | PullRequestContext };
  labelPrefix: string;
  selected?: boolean;
}) {
  const label = () => props.reference.context?.type === "mermaid-diagram" && !props.reference.context.diagramTitle
    ? tr("doc.mermaidDiagram") : props.reference.label;
  const tooltip = () => {
    const context = props.reference.context;
    const visible = label().trim();
    if (context?.type === "code-snippet") {
      const location = codeSnippetLocation(context);
      return location && location !== visible ? location : "";
    }
    if (context?.type === "pull-request") {
      const title = context.pullRequestTitle?.trim() ?? "";
      return title && title !== visible ? title : "";
    }
    if (context?.diagramTitle) {
      const title = context.diagramTitle.trim();
      return title && title !== visible ? title : "";
    }
    const detail = props.reference.detail?.trim();
    return detail && detail !== visible ? `${visible} · ${detail}` : "";
  };
  return (
    <View
      accessibilityLabel={`${props.labelPrefix}-${props.reference.kind}-${props.reference.label}`}
      tooltip={tooltip() ? <TooltipBubble shape="pill" text={tooltip()} /> : undefined}
      style={{
        flexDirection: "row", alignItems: "center", gap: space.xs,
        maxWidth: 224, paddingHorizontal: space.sm, marginHorizontal: space.hair,
        borderWidth: props.selected ? 1 : 0, borderRadius: radii.pill,
        borderCurve: "continuous",
        borderColor: props.selected ? palette().accent : "transparent",
        backgroundColor: palette().panelHover, userSelect: "none",
      }}
    >
      <Icon name={promptReferenceIcon(props.reference.kind)}
        size={12} color={palette().textSecondary} />
      <Text style={{
        ...textStyle("caption", { color: palette().textSecondary }), minWidth: 0, flexShrink: 1,
        fontWeight: "400", numberOfLines: 1, textOverflow: "ellipsis",
      }}>
        {label()}
      </Text>
    </View>
  );
}

/** Plain prose, with find-in-conversation hits (`searchKey`, `formatSearchKey`) marked in place. */
function SearchHitText(props: { text: string; segments: SearchSegment[] | null; active: number }) {
  return (
    <If when={props.segments} else={props.text}>
      {segments => (
        <Each of={segments()} key="index">
          {segment => (
            <If when={segment().hit !== null} else={segment().text}>
              <Text style={{ backgroundColor: searchHitColor(segment().hit === props.active) }}>{segment().text}</Text>
            </If>
          )}
        </Each>
      )}
    </If>
  );
}

/** Keep the surrounding prose in one native paragraph while drawing prompt objects inline. */
export function PromptReferenceText(props: { text: string; labelPrefix: string; style?: TextProps["style"]; searchKey?: string }) {
  const parts = computed(() => (hasPotentialPromptReference(props.text) ? promptReferenceParts(props.text) : null));
  const hasReferences = computed(() => {
    const list = parts();
    if (!list) return false;
    return list.length > 1 || (list.length === 1 && list[0]!.kind !== "text");
  });
  const search = computed(() => parseSearchKey(props.searchKey));
  /** Each text part's hits, numbered across the whole message; null without a search. */
  const segmentsOf = computed(() => {
    const hit = search();
    if (!hit) return null;
    const matcher = searchRegExp(hit.needle);
    const byStart = new Map<number, SearchSegment[]>();
    let ordinal = 0;
    for (const part of parts() ?? [{ kind: "text" as const, text: props.text, start: 0 }]) {
      if (part.kind !== "text") continue;
      const segments = splitSearchHits(part.text, matcher, ordinal);
      for (const segment of segments) if (segment.hit !== null) ordinal = segment.hit + 1;
      byStart.set(part.start, segments);
    }
    return byStart;
  });
  const activeHit = () => search()?.active ?? -1;
  return (
    <Text style={props.style}>
      <If when={hasReferences()} else={<SearchHitText text={props.text} segments={segmentsOf()?.get(0) ?? null} active={activeHit()} />}>
        <Each of={parts() ?? []} key={part => `${part.kind}:${part.start}`}>
          {part => {
            const reference = () => {
              const value = part();
              return value.kind === "text" ? null : value;
            };
            const text = () => {
              const value = part();
              return value.kind === "text" ? value.text : "";
            };
            const textView = <SearchHitText text={text()} segments={segmentsOf()?.get(part().start) ?? null} active={activeHit()} />;
            return <If when={reference()} else={textView}>
              {item => <PromptReferenceCapsule reference={item()} labelPrefix={props.labelPrefix} />}
            </If>;
          }}
        </Each>
      </If>
    </Text>
  );
}
