import { computed, signal, Text, View, type JSX } from "nsh";
import { tr, type MessageKey } from "../i18n";
import { palette, space, textStyle } from "../theme";
import { Icon, type IconName } from "../ui/icons";
import { ConfigRow, ConfigSection, configInlineRowStyle } from "../ui/primitives";

const categories = {
  command: { label: "settings.externalImports.catalog.commands", icon: "command" },
  tool: { label: "settings.externalImports.catalog.tools", icon: "wrench" },
  subagent: { label: "settings.externalImports.catalog.subagents", icon: "agent" },
  skills: { label: "settings.externalImports.catalog.skills", icon: "notes" },
  mcp: { label: "settings.externalImports.catalog.mcp", icon: "server" },
  hooks: { label: "settings.externalImports.catalog.hooks", icon: "network" },
  instruction: { label: "settings.externalImports.catalog.instructions", icon: "file-text" },
  pets: { label: "settings.externalImports.catalog.pets", icon: "sparkles" },
} as const satisfies Record<string, { label: MessageKey; icon: IconName }>;

export type ExternalResourceDetail = keyof typeof categories;
export type ExternalResourceStatus = { state: "ready"; count: number } | { state: "loading" | "failed" | "unsupported" };

/** Search only the text projected into the resource list. Reviewed candidates stay host-owned. */
export function matchesExternalResource(query: string, ...labels: Array<string | undefined>): boolean {
  return !query || labels.some(label => label?.toLowerCase().includes(query));
}

export function resourceSelection(visibleIds: () => string[]) {
  const selected = signal(new Set<string>());
  const visibleSelected = computed(() => visibleIds().filter(id => selected().has(id)));
  function update(ids: string[], checked: boolean) {
    selected.update(current => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }
  return { selected, visibleSelected, update };
}

export function externalResourceCategoryLabel(kind: ExternalResourceDetail): string {
  return tr(categories[kind].label);
}

/** Keep the list in a stable order while each resource reports its status. */
export function ExternalResourceOverview(props: {
  ecosystemId: string;
  name: string;
  locked: boolean;
  status: (kind: ExternalResourceDetail) => string | null;
  onOpen: (kind: ExternalResourceDetail) => void;
  actions?: JSX.Element;
}) {
  const kinds = Object.keys(categories) as ExternalResourceDetail[];
  const rows = computed(() => kinds.filter(kind =>
    (props.ecosystemId !== "cursor" || kind === "skills") && props.status(kind) !== null));
  return <ConfigSection title={tr("settings.externalImports.sourceResources", { name: props.name })} flush
    extra={<View style={{ ...configInlineRowStyle, flexWrap: "wrap", gap: space.sm }}>{props.actions}</View>}>
    <View testID="external-import-resource-overview">
      <If when={rows().length > 0} else={
        <ConfigRow label={tr("settings.externalImports.noResources")} divider={false} />
      }>
        <Each of={rows()} key={kind => kind}>{(kind, index) =>
          <ConfigRow testID={"external-import-options-" + kind()} label={externalResourceCategoryLabel(kind())}
            labelLeading={<Icon name={categories[kind()].icon} size={16} color={palette().textSecondary} />}
            wrap={false} topDivider={index() > 0} divider={false} disabled={props.locked}
            onPress={() => props.onOpen(kind())}>
            <Text style={textStyle("caption", { color: palette().textSecondary })}>{props.status(kind())}</Text>
            <Icon name="chevron-right" size={14} color={palette().textMuted} />
          </ConfigRow>
        }</Each>
      </If>
    </View>
  </ConfigSection>;
}
