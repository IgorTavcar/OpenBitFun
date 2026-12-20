import { Text, View, mount, signal } from "nsh";
import { compactLayout, layout, palette } from "../../src/theme";
import { FloatingNotice, ModalDialog, ToastHost, pushToast } from "../../src/ui/overlays";
import { Button } from "../../src/ui/primitives";

function ToastHarness() {
  const issue = signal(false);
  const deletedNotice = signal(false);
  const persistentNotice = signal(false);
  const undefinedActionNotice = signal(false);
  const modal = signal(false);
  const modalIssue = signal(false);
  return (
    <View onLayout={event => compactLayout.set(event.bounds.size.width <= layout.phoneMaxWidth)}
      style={{ flex: 1, backgroundColor: palette().canvas }}>
      <View role="button" accessibilityLabel="push-success" onPress={() => pushToast("Saved settings", "success")}>
        <Text>push-success</Text>
      </View>
      <View role="button" accessibilityLabel="push-error" onPress={() => pushToast("Action failed", "error")}>
        <Text>push-error</Text>
      </View>
      <View role="button" accessibilityLabel="push-options" onPress={() => pushToast({
        message: "Deleted item via options",
        tone: "neutral",
        icon: "check-circle",
      })}>
        <Text>push-options</Text>
      </View>
      <View role="button" accessibilityLabel="push-long-error" onPress={() =>
        pushToast(`Failed to open folder: ${"long-directory/".repeat(24)}missing-folder`, "error")}>
        <Text>push-long-error</Text>
      </View>
      <View role="button" accessibilityLabel="show-scoped" onPress={() => issue.set(true)}>
        <Text>show-scoped</Text>
      </View>
      <View role="button" accessibilityLabel="show-deleted-notice" onPress={() => deletedNotice.set(true)}>
        <Text>show-deleted-notice</Text>
      </View>
      <View role="button" accessibilityLabel="show-persistent" onPress={() => persistentNotice.set(true)}>
        <Text>show-persistent</Text>
      </View>
      <View role="button" accessibilityLabel="show-undefined-action" onPress={() => undefinedActionNotice.set(true)}>
        <Text>show-undefined-action</Text>
      </View>
      <If when={issue()}>
        <FloatingNotice accessibilityLabel="scoped-notice" message="Needs attention" tone="warning"
          actionLabel="Resolve" onAction={() => issue.set(false)} />
      </If>
      <If when={deletedNotice()}>
        <FloatingNotice
          tone="neutral"
          icon="check-circle"
          message="Deleted item via notice"
          onDismiss={() => deletedNotice.set(false)}
        />
      </If>
      <If when={persistentNotice()}>
        <FloatingNotice
          persistent
          accessibilityLabel="persistent-notice"
          message="Reconnecting to host"
          tone="info"
          onDismiss={() => persistentNotice.set(false)}
        />
      </If>
      <If when={undefinedActionNotice()}>
        <FloatingNotice
          accessibilityLabel="undefined-action-notice"
          message="Error with optional action"
          tone="danger"
          action={undefined}
          onDismiss={() => undefinedActionNotice.set(false)}
        />
      </If>
      <View role="button" accessibilityLabel="open-modal" onPress={() => modal.set(true)}><Text>open-modal</Text></View>
      <ModalDialog open={modal()} title="Edit" accessibilityLabel="edit-modal" onClose={() => modal.set(false)}
        footer={<View testID="modal-footer">
          <Button label="Close" accessibilityLabel="close-modal" onPress={() => modal.set(false)} />
        </View>}>
        <View testID="modal-content" role="button" accessibilityLabel="validate" onPress={() => modalIssue.set(true)}>
          <Text>validate</Text>
        </View>
        <If when={modalIssue()}>
          <FloatingNotice message="Validation failed" tone="danger" actionLabel="Try again" onAction={() => modalIssue.set(false)} />
        </If>
      </ModalDialog>
      <View testID="content-after-notice" style={{ flex: 1, minHeight: 0 }} />
      <ToastHost />
    </View>
  );
}

mount(ToastHarness);
