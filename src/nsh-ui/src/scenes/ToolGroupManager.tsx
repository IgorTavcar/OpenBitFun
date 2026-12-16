import { cleanup, computed, signal, Text, View } from "nsh";
import { setToolSelection, updateUserToolGroups, type UserToolGroup } from "../agentToolGroups";
import { formatCount, formatPlural } from "../format";
import { localizeHostError, tr } from "../i18n";
import { compactLayout, layout, palette, space, textStyle, uiFontWeight } from "../theme";
import { ChoiceCheckbox } from "../ui/ChoiceIndicator";
import { FloatingNotice, ModalDialog } from "../ui/overlays";
import { Badge, Button, IconButton, InlineConfirmBar, InlineDeleteConfirm, InputBox, SearchField } from "../ui/primitives";
import { InsetGroup } from "../ui/studio";
import { LibraryModalField, libraryTouchStyle } from "./LibraryChrome";

interface ToolGroupManagerProps {
  target: string | null;
  current: () => boolean;
  groups: readonly UserToolGroup[];
  toolNames: readonly string[];
  onChange: (groups: UserToolGroup[]) => void;
  onClose: () => void;
}

interface GroupDraft {
  original: UserToolGroup | null;
  name: string;
  toolNames: string[];
}

function requireUnchanged(groups: UserToolGroup[], original: UserToolGroup): UserToolGroup {
  const current = groups.find(group => group.id === original.id);
  if (!current || current.name !== original.name || current.toolNames.length !== original.toolNames.length ||
    current.toolNames.some((name, index) => name !== original.toolNames[index])) {
    throw new Error(tr("agents.toolGroups.conflict"));
  }
  return current;
}

export function ToolGroupManager(props: ToolGroupManagerProps) {
  const draft = signal<GroupDraft | null>(null);
  const query = signal("");
  const saving = signal(false);
  const error = signal("");
  const confirmDiscard = signal(false);
  let mounted = true;
  cleanup(() => { mounted = false; });

  const catalog = computed(() => new Set(props.toolNames));
  const choices = computed(() => {
    const search = query().trim().toLowerCase();
    return [...catalog()].filter(name => name.toLowerCase().includes(search)).sort((a, b) => a.localeCompare(b));
  });
  const unavailable = computed(() => (draft()?.toolNames ?? []).filter(name => !catalog().has(name)));
  const edit = (group: GroupDraft | null) => {
    draft.set(group);
    query.set("");
    error.set("");
    confirmDiscard.set(false);
  };
  const mutate = async (update: (groups: UserToolGroup[]) => UserToolGroup[]) => {
    if (saving()) return false;
    saving.set(true);
    error.set("");
    try {
      const result = await updateUserToolGroups(props.target, () => mounted && props.current(), update);
      if (!mounted || !result) return false;
      props.onChange(result.groups);
      return true;
    } catch (err) {
      if (mounted) error.set(localizeHostError(err));
      return false;
    } finally {
      if (mounted) saving.set(false);
    }
  };
  const save = async () => {
    const item = draft();
    if (!item || confirmDiscard()) return;
    const name = item.name.trim();
    if (!name) {
      error.set(tr("agents.toolGroups.validation.nameRequired"));
      return;
    }
    if (!item.toolNames.length) {
      error.set(tr("agents.toolGroups.validation.toolsRequired"));
      return;
    }
    if (await mutate(groups => {
      const original = item.original;
      if (groups.some(group => group.id !== original?.id && group.name.trim().toLowerCase() === name.toLowerCase())) {
        throw new Error(tr("agents.toolGroups.validation.nameDuplicate"));
      }
      if (!original) {
        const id = globalThis.crypto?.randomUUID?.() ?? `tool_group_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        return [...groups, { id, name, toolNames: item.toolNames }];
      }
      const current = requireUnchanged(groups, original);
      return groups.map(group => group === current ? { ...group, name, toolNames: item.toolNames } : group);
    })) edit(null);
  };
  const move = (id: string, delta: -1 | 1) => {
    void mutate(groups => {
      const index = groups.findIndex(group => group.id === id);
      const nextIndex = index + delta;
      if (index < 0) throw new Error(tr("agents.toolGroups.conflict"));
      if (nextIndex < 0 || nextIndex >= groups.length) return groups;
      const next = [...groups];
      [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
      return next;
    });
  };
  const isDraftDirty = () => {
    const item = draft();
    if (!item) return false;
    const originalNames = item.original?.toolNames ?? [];
    return item.name !== (item.original?.name ?? "") || item.toolNames.length !== originalNames.length ||
      item.toolNames.some((name, index) => name !== originalNames[index]);
  };
  const backToList = () => {
    if (saving()) return;
    if (isDraftDirty()) confirmDiscard.set(true);
    else edit(null);
  };
  const close = () => {
    if (saving()) return;
    if (!draft()) {
      props.onClose();
      return;
    }
    backToList();
  };

  return (
    <ModalDialog
      open
      title={draft() ? tr(draft()?.original ? "agents.toolGroups.editGroup" : "agents.toolGroups.createGroup") : tr("agents.toolGroups.manageTitle")}
      leading={
        draft() ? (
          <IconButton
            icon="arrow-left"
            size="sm"
            disabled={saving()}
            tooltip={tr("common.back")}
            accessibilityLabel="agent-tool-group-back"
            style={libraryTouchStyle(true)}
            onPress={backToList}
          />
        ) : undefined
      }
      size="lg"
      keepOpenOnBackdrop={Boolean(draft())}
      accessibilityLabel="agent-tool-group-manager"
      onClose={close}
      onSubmit={draft() ? () => void save() : undefined}
      footer={
        <If
          when={confirmDiscard()}
          else={
            <If
              when={draft() !== null}
              else={
                <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                  <Button
                    label={tr("agents.toolGroups.createGroup")}
                    leadingIcon="plus"
                    variant="secondary"
                    size="sm"
                    pill={false}
                    disabled={saving()}
                    accessibilityLabel="agent-tool-group-add"
                    onPress={() => edit({ original: null, name: "", toolNames: [] })}
                  />
                  <Button
                    label={tr("common.done")}
                    variant="primary"
                    size="sm"
                    pill={false}
                    disabled={saving()}
                    accessibilityLabel="agent-tool-group-done"
                    onPress={close}
                  />
                </View>
              }
            >
              <Button
                label={tr("common.cancel")}
                variant="ghost"
                size="sm"
                disabled={saving()}
                accessibilityLabel="agent-tool-group-cancel"
                onPress={backToList}
              />
              <Button
                label={tr("agents.toolGroups.saveGroup")}
                variant="primary"
                size="sm"
                pill={false}
                loading={saving()}
                disabled={saving()}
                accessibilityLabel="agent-tool-group-save"
                onPress={() => void save()}
              />
            </If>
          }
        >
          <InlineConfirmBar
            message={tr("agents.toolGroups.discardMessage")}
            danger
            confirmLabel={tr("common.discardChanges")}
            cancelLabel={tr("common.cancel")}
            onConfirm={() => edit(null)}
            onCancel={() => confirmDiscard.set(false)}
          />
        </If>
      }
    >
      <View style={{ gap: space.lg }}>
        <If when={error()}>
          {message => <FloatingNotice tone="warning" message={message()} />}
        </If>
        <If
          when={draft()}
          else={
            <If
              when={props.groups.length > 0}
              else={
                <Text style={textStyle("smallBody", { color: palette().textMuted })}>
                  {tr("agents.toolGroups.noUserGroups")}
                </Text>
              }
            >
              <InsetGroup>
                <Each of={props.groups} key={group => group.id}>
                  {(group, index) => {
                    const missing = () => group().toolNames.filter(name => !catalog().has(name)).length;
                    const countLabel = () => formatPlural(
                      group().toolNames.length,
                      "agents.toolGroups.groupCountOne",
                      "agents.toolGroups.groupCount",
                    );
                    return (
                      <View
                        style={{
                          flexDirection: "row",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: space.sm,
                          paddingVertical: space.sm,
                          paddingHorizontal: space.lg,
                          borderTopWidth: index() > 0 ? 1 : 0,
                          borderColor: palette().borderSubtle,
                        }}
                      >
                        <View style={{ flexGrow: 1, minWidth: 0, gap: space.hair }}>
                          <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("500") }}>{group().name}</Text>
                          <Text style={textStyle("caption", { color: palette().textMuted })}>
                            {missing()
                              ? `${countLabel()} · ${tr("agents.toolGroups.unavailableCount", { count: formatCount(missing()) })}`
                              : countLabel()}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
                          <IconButton
                            icon="arrow-up"
                            size="xs"
                            disabled={saving() || index() === 0}
                            tooltip={tr("agents.toolGroups.moveUp")}
                            accessibilityLabel={`agent-tool-group-up-${group().id}`}
                            onPress={() => move(group().id, -1)}
                          />
                          <IconButton
                            icon="arrow-down"
                            size="xs"
                            disabled={saving() || index() === props.groups.length - 1}
                            tooltip={tr("agents.toolGroups.moveDown")}
                            accessibilityLabel={`agent-tool-group-down-${group().id}`}
                            onPress={() => move(group().id, 1)}
                          />
                          <IconButton
                            icon="edit"
                            size="xs"
                            disabled={saving()}
                            tooltip={tr("agents.toolGroups.editGroup")}
                            accessibilityLabel={`agent-tool-group-edit-${group().id}`}
                            onPress={() => {
                              const original = group();
                              edit({ original, name: original.name, toolNames: original.toolNames });
                            }}
                          />
                          <InlineDeleteConfirm
                            size="xs"
                            disabled={saving()}
                            tooltip={tr("agents.toolGroups.deleteGroup")}
                            accessibilityLabel={`agent-tool-group-delete-${group().id}`}
                            onConfirm={() => {
                              const original = group();
                              void mutate(groups => {
                                const current = requireUnchanged(groups, original);
                                return groups.filter(item => item !== current);
                              });
                            }}
                          />
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </InsetGroup>
            </If>
          }
        >
          {item => (
            <View style={{ gap: space.lg }}>
              <LibraryModalField label={tr("agents.toolGroups.groupName")}>
                <InputBox
                  size="md"
                  variant="soft"
                  placeholder={tr("agents.toolGroups.groupNamePlaceholder")}
                  accessibilityLabel="agent-tool-group-name"
                  value={item().name}
                  disabled={saving()}
                  onChange={name => draft.set({ ...item(), name })}
                  onSubmit={() => void save()}
                />
              </LibraryModalField>
              <LibraryModalField
                label={tr("settings.section.tools")}
                right={
                  <Text style={textStyle("caption", { tabular: true })}>
                    {tr("skills.groups.selectedProgress", {
                      selected: formatCount(item().toolNames.length),
                      total: formatCount(catalog().size),
                    })}
                  </Text>
                }
              >
                <View style={{ gap: space.sm }}>
                  <If when={props.toolNames.length > 0}>
                    <SearchField
                      size="sm"
                      pill={false}
                      value={query()}
                      placeholder={tr("agents.filterTools")}
                      accessibilityLabel="agent-tool-group-search"
                      onChange={value => query.set(value)}
                    />
                  </If>
                  <If when={choices().length > 0}>
                    <InsetGroup>
                      <Each of={choices()} key={name => name}>
                        {(name, index) => (
                          <ChoiceCheckbox
                            checked={item().toolNames.includes(name())}
                            disabled={saving()}
                            accessibilityLabel={name()}
                            testID={`agent-tool-group-tool-${name()}`}
                            style={{
                              minHeight: compactLayout() ? layout.touchTarget : 38,
                              paddingHorizontal: space.md,
                              paddingVertical: space.xs,
                              borderTopWidth: index() > 0 ? 1 : 0,
                              borderColor: palette().borderSubtle,
                            }}
                            onChange={checked =>
                              draft.set({ ...item(), toolNames: setToolSelection(item().toolNames, [name()], checked) })
                            }
                          >
                            <Text style={{ ...textStyle("label"), flex: 1, minWidth: 0 }}>{name()}</Text>
                          </ChoiceCheckbox>
                        )}
                      </Each>
                    </InsetGroup>
                  </If>
                  <If when={!choices().length}>
                    <Text style={textStyle("caption", { color: palette().textMuted })}>
                      {tr(query().trim() ? "agents.noToolsMatch" : "agents.noTools")}
                    </Text>
                  </If>
                  <If when={unavailable().length > 0}>
                    <Text style={textStyle("caption", { color: palette().textMuted })}>
                      {tr("agents.toolGroups.unavailableCount", { count: formatCount(unavailable().length) })}
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                      <Each of={unavailable()} key={name => name}>
                        {name => <Badge tone="neutral" label={name()} />}
                      </Each>
                    </View>
                  </If>
                </View>
              </LibraryModalField>
            </View>
          )}
        </If>
      </View>
    </ModalDialog>
  );
}
