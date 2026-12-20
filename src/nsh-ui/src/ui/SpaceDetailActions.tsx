import { effect, signal, Text, untracked, View } from "nsh";
import { localizeHostError, tr } from "../i18n";
import { changeSpaceSystemApp, readSpaceSystemApp, spaceSystemAppBusy,
  spaceSystemAppRevision, spaceSystemAppScope } from "../spaceSystemAppStore";
import { pinnedSpaceIds, setSpacePinned, spacePinsReady } from "../spaceNavigationStore";
import { openSpaceWindow, spaceInCurrentCatalog, spaceOpening, spaceWindowBlockedReason, type SpaceMeta } from "../spacesStore";
import { deviceContext } from "../state";
import { palette, space, textStyle } from "../theme";
import { libraryTouchStyle } from "../scenes/LibraryChrome";
import { Button } from "./primitives";
import { InsetRow } from "./studio";

export function SpacePinButton(props: { appId: string; accessibilityLabel: string }) {
  const pinned = () => pinnedSpaceIds().includes(props.appId);
  return (
    <Button
      label={tr(pinned() ? "spaces.unpinFromSidebar" : "spaces.pinToSidebar")}
      leadingIcon="pin"
      variant="secondary"
      size="sm"
      pill={false}
      accessibilityLabel={props.accessibilityLabel}
      disabled={!spacePinsReady() || !spaceInCurrentCatalog(props.appId)}
      style={libraryTouchStyle()}
      onPress={() => {
        if (spaceInCurrentCatalog(props.appId)) setSpacePinned(props.appId, !pinned(), deviceContext());
      }}
    />
  );
}

export function SpaceWindowButton(props: { appId: string; accessibilityLabel: string; disabled?: boolean }) {
  return (
    <If when={!spaceWindowBlockedReason()}>
      <Button
        label={tr("spaces.openWindow")}
        leadingIcon="external-link"
        variant="secondary"
        size="sm"
        pill={false}
        accessibilityLabel={props.accessibilityLabel}
        disabled={props.disabled || spaceOpening() !== null || !spaceInCurrentCatalog(props.appId)}
        style={libraryTouchStyle()}
        onPress={() => {
          if (spaceInCurrentCatalog(props.appId)) void openSpaceWindow(props.appId);
        }}
      />
    </If>
  );
}

/**
 * Desktop system-app integration rendered calmly as one `InsetRow` inside the
 * Space's Information group (never jamming error text into the header action bar).
 */
export function SpaceSystemAppRow(props: { app: () => SpaceMeta }) {
  const installed = signal<boolean | null>(null);
  const error = signal("");
  const retry = signal(0);
  effect(() => {
    const scope = spaceSystemAppScope();
    const appId = props.app().id;
    void spaceSystemAppRevision();
    void retry();
    installed.set(null);
    error.set("");
    if (scope.blocked) return;
    let current = true;
    untracked(() => {
      void readSpaceSystemApp(appId).then(value => {
        if (current && scope === spaceSystemAppScope()) installed.set(value);
      }).catch((cause: unknown) => {
        if (current && scope === spaceSystemAppScope()) {
          error.set(localizeHostError(cause instanceof Error ? cause.message : cause));
        }
      });
    });
    return () => { current = false; };
  });

  return (
    <If when={!spaceSystemAppScope().blocked}>
      <InsetRow
        label={tr("spaces.systemApp.add")}
        detail={error() || undefined}
        trailing={
          <If
            when={error()}
            else={
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <Button
                  label={tr(installed() ? "spaces.systemApp.update" : "spaces.systemApp.add")}
                  leadingIcon={installed() ? "refresh" : "download"}
                  variant="secondary"
                  size="xs"
                  pill={false}
                  accessibilityLabel="space-system-app-install"
                  loading={installed() === null}
                  disabled={installed() === null || spaceSystemAppBusy() !== null}
                  onPress={() => void changeSpaceSystemApp(props.app(), installed() ? "update" : "install")}
                />
                <If when={installed() === true}>
                  <Button
                    label={tr("spaces.systemApp.remove")}
                    leadingIcon="trash"
                    variant="ghost"
                    size="xs"
                    tooltip={tr("spaces.systemApp.removeHint")}
                    accessibilityLabel="space-system-app-remove"
                    disabled={spaceSystemAppBusy() !== null}
                    onPress={() => void changeSpaceSystemApp(props.app(), "remove")}
                  />
                </If>
              </View>
            }
          >
            {message => (
              <Button
                label={tr("spaces.systemApp.retry")}
                leadingIcon="refresh"
                variant="secondary"
                size="xs"
                pill={false}
                tooltip={message()}
                accessibilityLabel="space-system-app-retry"
                onPress={() => retry.update(value => value + 1)}
              />
            )}
          </If>
        }
      />
    </If>
  );
}

/** Backwards-compatible alias if any consumer renders inline actions. */
export function SpaceSystemAppActions(props: { app: () => SpaceMeta }) {
  return <SpaceSystemAppRow app={props.app} />;
}

export function SpaceStatusLabel(props: { running: boolean }) {
  return (
    <Text style={textStyle("caption", { color: props.running ? palette().accent : palette().textSecondary })}>
      {tr(props.running ? "spaces.workerRunning" : "spaces.detail.idle")}
    </Text>
  );
}
