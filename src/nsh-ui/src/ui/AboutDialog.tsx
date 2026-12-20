import { openUrl, signal, Text, View } from "nsh";
import { controllerAppVersion, invokeCommand } from "../bridge";
import { formatPercent } from "../format";
import { localizeHostError, tr } from "../i18n";
import { compactLayout, controlHeight, palette, radii, space, textStyle, uiFontWeight } from "../theme";
import { Spinner } from "./motion";
import { ModalDialog, pushToast } from "./overlays";
import { Button, IconButton, SkeletonBlock, StatusDot } from "./primitives";
import { OpenBitFunLogoMark } from "./studio";

export const GITHUB_REPOSITORY_URL = "https://github.com/GCWing/OpenBitFun";
const RELEASE_NOTES_URL = `${GITHUB_REPOSITORY_URL}/releases`;
const LICENSES_URL = `${GITHUB_REPOSITORY_URL}/blob/main/LICENSE`;

// The desktop artwork column follows the 192 pt composition of the 1.x About dialog.
const ARTWORK_COLUMN_WIDTH = 192;
const MARK_SIZE = 160;

export type AboutUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "installing";

export interface AboutUpdateState {
  phase: AboutUpdatePhase;
  version: string;
  fraction: number | null;
  upToDate?: boolean;
  error?: string;
  onCheck: () => void;
  onDownload: () => void;
  onInstall: () => void;
}

interface AboutDialogProps {
  update?: AboutUpdateState;
}

interface AboutFacts {
  version: string;
  platform: string;
}

export const aboutOpen = signal(false);
const aboutFacts = signal<AboutFacts | null>(null);
const aboutLoading = signal(false);
const aboutError = signal("");

function formatAboutError(raw: string): string {
  const lower = raw.toLowerCase();
  if (
    lower.includes("development host has no fixture") ||
    lower.includes("not implemented") ||
    lower.includes("unknown command")
  ) {
    return tr("error.unsupported");
  }
  return tr("shell.about.readFailed", { error: localizeHostError(raw) });
}

function formatPlatformName(raw?: string): string {
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower === "macos" || lower === "darwin") return "macOS";
  if (lower === "windows" || lower === "win32") return "Windows";
  if (lower === "linux") return "Linux";
  return raw;
}

async function loadAboutFacts(): Promise<void> {
  aboutError.set("");
  aboutLoading.set(true);
  try {
    const [nativeVersion, system] = await Promise.all([
      controllerAppVersion(),
      invokeCommand<{ platform?: string; arch?: string }>(
        "get_system_info",
        {},
      ).catch(() => null),
    ]);
    const version = nativeVersion ?? (await invokeCommand<string>("get_app_version", {}));
    aboutFacts.set({
      version: typeof version === "string" ? version : "",
      platform: [formatPlatformName(system?.platform), system?.arch].filter(Boolean).join(" · "),
    });
  } catch (error) {
    aboutFacts.set(null);
    aboutError.set(error instanceof Error ? error.message : String(error));
  } finally {
    aboutLoading.set(false);
  }
}

export function openAboutDialog(): void {
  aboutOpen.set(true);
  void loadAboutFacts();
}

function openLink(url: string): void {
  void openUrl(url).catch(() => pushToast(tr("shell.about.openFailed"), "error"));
}

const UPDATE_DOT_SIZE = 6;

function AboutUpdatePanel(props: AboutDialogProps) {
  const state = () => props.update;
  const phase = () => state()?.phase ?? "idle";
  const version = () => state()?.version ?? "";
  const error = () => state()?.error ?? "";
  const showPanel = () => Boolean(state()) && (phase() !== "idle" && phase() !== "checking" || Boolean(error()));
  const percentText = () => {
    if (phase() === "verifying") return "100%";
    return formatPercent(state()?.fraction ?? null);
  };
  const progressRatio = () => {
    if (phase() === "verifying") return 1;
    const value = state()?.fraction;
    if (value === null || value === undefined || !Number.isFinite(value)) return null;
    return Math.max(0, Math.min(1, value));
  };
  const progressLabel = () => {
    if (phase() === "verifying") return tr("about.updateVerifying", { version: version() });
    return tr("about.updateDownloading", { version: version() });
  };

  return (
    <If when={showPanel()}>
      <View
        testID="about-update-panel"
        style={{
          marginTop: space.lg,
          paddingTop: space.lg,
          borderTopWidth: 1,
          borderColor: palette().borderSubtle,
          gap: space.sm,
        }}
      >
        <If when={phase() === "available"}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
            <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <StatusDot kind="accent" size={UPDATE_DOT_SIZE} />
                <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("600"), flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>
                  {tr("about.updateAvailable")}
                </Text>
              </View>
              <Text
                style={{
                  ...textStyle("caption", { color: palette().textSecondary, tabular: true }),
                  paddingLeft: UPDATE_DOT_SIZE + space.sm,
                  userSelect: "text",
                }}
              >
                {version()}
              </Text>
            </View>
            <Button
              testID="about-update-action"
              label={tr("about.updateDownloadAction")}
              accessibilityLabel={tr("shell.updates.download", { version: version() })}
              leadingIcon="download"
              variant="primary"
              size="sm"
              style={{ paddingHorizontal: space.md, flexShrink: 0 }}
              onPress={() => state()?.onDownload()}
            />
          </View>
        </If>

        <If when={phase() === "downloading" || phase() === "verifying"}>
          <View
            role="progressbar"
            testID="about-update-progress"
            accessibilityLabel={percentText() ? `${progressLabel()} ${percentText()}` : progressLabel()}
            accessibilityValue={{ text: percentText() || progressLabel() }}
            style={{ gap: space.sm }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
                <Spinner size={12} color={palette().accent} />
                <Text style={{ ...textStyle("caption", { color: palette().text, tabular: true }), flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>
                  {progressLabel()}
                </Text>
              </View>
              <If when={percentText()}>
                {percent => (
                  <Text style={{ ...textStyle("caption", { color: palette().textSecondary, tabular: true }), fontWeight: uiFontWeight("500"), flexShrink: 0 }}>
                    {percent()}
                  </Text>
                )}
              </If>
            </View>
            <View
              style={{
                width: "100%",
                height: 4,
                borderRadius: radii.pill,
                backgroundColor: palette().segmentedTrackBg,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  width: progressRatio() === null ? "24%" : `${Math.round((progressRatio() ?? 0) * 100)}%`,
                  height: "100%",
                  borderRadius: radii.pill,
                  backgroundColor: palette().accent,
                  opacity: progressRatio() === null ? 0.45 : 1,
                }}
              />
            </View>
          </View>
        </If>

        <If when={phase() === "ready"}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
            <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <StatusDot kind="success" size={UPDATE_DOT_SIZE} />
                <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("600"), flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>
                  {tr("about.updateReady")}
                </Text>
              </View>
              <Text
                style={{
                  ...textStyle("caption", { color: palette().textSecondary, tabular: true }),
                  paddingLeft: UPDATE_DOT_SIZE + space.sm,
                  userSelect: "text",
                }}
              >
                {version()}
              </Text>
            </View>
            <Button
              testID="about-update-action"
              label={tr("about.updateRestartAction")}
              accessibilityLabel={tr("shell.updates.install", { version: version() })}
              leadingIcon="refresh"
              variant="primary"
              size="sm"
              style={{ paddingHorizontal: space.md, flexShrink: 0 }}
              onPress={() => state()?.onInstall()}
            />
          </View>
        </If>

        <If when={phase() === "installing"}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: controlHeight.sm }}>
            <Spinner size={12} color={palette().accent} />
            <Text style={{ ...textStyle("caption", { color: palette().text, tabular: true }), flexShrink: 1 }}>
              {tr("about.updateInstalling", { version: version() })}
            </Text>
          </View>
        </If>

        <If when={error()}>
          {message => (
            <Text testID="about-update-error" style={{ ...textStyle("caption", { color: palette().danger }), numberOfLines: 2 }}>
              {message()}
            </Text>
          )}
        </If>
      </View>
    </If>
  );
}

function AboutFactsPanel(props: AboutDialogProps) {
  const state = () => props.update;
  const phase = () => state()?.phase ?? "idle";

  return (
    <View style={{ marginTop: space.xl, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: controlHeight.sm, gap: space.md }}>
        <Text style={{ ...textStyle("label", { color: palette().textSecondary }), minWidth: space.x6l }}>
          {tr("about.version")}
        </Text>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
          <If
            when={aboutLoading() && !aboutFacts()}
            else={
              <Text style={{ ...textStyle("body", { tabular: true }), flexShrink: 1, userSelect: "text" }}>
                {aboutFacts()?.version || tr("shell.about.notAvailable")}
              </Text>
            }
          >
            <SkeletonBlock width={space.x5l} height={space.md} />
          </If>
          <If when={Boolean(state()) && phase() === "checking"}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.chip }}>
              <Spinner size={12} color={palette().textMuted} />
              <Text style={textStyle("caption", { color: palette().textMuted })}>
                {tr("about.updateChecking")}
              </Text>
            </View>
          </If>
          <If when={Boolean(state()) && phase() === "idle"}>
            <Button
              testID="about-update-action"
              label={state()?.upToDate ? tr("about.updateUpToDate") : tr("shell.updates.check")}
              accessibilityLabel={tr("shell.updates.check")}
              leadingIcon={state()?.upToDate ? "check" : undefined}
              variant="ghost"
              size="xs"
              style={{ paddingHorizontal: space.sm }}
              onPress={() => state()?.onCheck()}
            />
          </If>
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: controlHeight.sm, gap: space.md }}>
        <Text style={{ ...textStyle("label", { color: palette().textSecondary }), minWidth: space.x6l }}>
          {tr("shell.about.platform")}
        </Text>
        <Text style={{ ...textStyle("body"), flex: 1, minWidth: 0, userSelect: "text" }}>
          {aboutFacts()?.platform || tr("shell.about.notAvailable")}
        </Text>
      </View>
      <AboutUpdatePanel update={props.update} />
      <If when={aboutError()}>
        {message => (
          <Text style={{ ...textStyle("caption", { color: palette().danger }), marginTop: space.sm }}>
            {formatAboutError(message())}
          </Text>
        )}
      </If>
    </View>
  );
}

export function AboutDialog(props: AboutDialogProps) {
  const closeDialog = () => aboutOpen.set(false);

  return (
    <ModalDialog open={aboutOpen()} size="lg" accessibilityLabel={tr("shell.about.title")} onClose={closeDialog}>
      <View style={{ position: "relative", width: "100%", paddingHorizontal: compactLayout() ? 0 : space.sm }}>
        <IconButton
          icon="close"
          size="sm"
          tooltip={tr("common.close")}
          accessibilityLabel={tr("common.close")}
          testID="about-close"
          style={{ position: "absolute", top: -space.sm, right: -space.sm, zIndex: 1 }}
          onPress={closeDialog}
        />
        <View style={{
          flexDirection: compactLayout() ? "column" : "row",
          alignItems: compactLayout() ? "stretch" : "center",
          gap: compactLayout() ? space.xl : space.x4l,
          paddingTop: compactLayout() ? space.xs : space.lg,
          paddingBottom: compactLayout() ? space.xl : space.x3l,
        }}>
          <View style={{
            width: compactLayout() ? undefined : ARTWORK_COLUMN_WIDTH,
            flexShrink: 0,
            flexDirection: compactLayout() ? "row" : "column",
            alignItems: "center",
            gap: compactLayout() ? space.lg : space.xl,
          }}>
            <OpenBitFunLogoMark size={compactLayout() ? space.x6l : MARK_SIZE} color={palette().text} />
            <Text style={{
              ...textStyle("micro", { color: palette().textSecondary, uppercase: true }),
              textAlign: compactLayout() ? "left" : "center",
            }}>
              {tr("about.brandStatement")}
            </Text>
          </View>
          <View style={{ flex: compactLayout() ? undefined : 1, minWidth: 0 }}>
            <Text style={{ ...textStyle("display"), paddingRight: compactLayout() ? 0 : space.xxl }}>
              {tr("product.name")}
            </Text>
            <Text style={{ ...textStyle("smallBody", { color: palette().textSecondary }), marginTop: space.xs }}>
              {tr("about.tagline")}
            </Text>
            <AboutFactsPanel update={props.update} />
          </View>
        </View>
        <View style={{
          borderTopWidth: 1,
          borderColor: palette().borderSubtle,
          paddingTop: space.lg,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space.sm,
        }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
            <Button
              label={tr("about.releaseNotes")}
              variant="ghost"
              size="sm"
              trailingIcon="external-link"
              style={{ paddingHorizontal: space.xs }}
              testID="about-release-notes"
              accessibilityLabel={tr("about.releaseNotes")}
              onPress={() => openLink(RELEASE_NOTES_URL)}
            />
            <Button
              label={tr("about.licenses")}
              variant="ghost"
              size="sm"
              trailingIcon="external-link"
              style={{ paddingHorizontal: space.xs }}
              testID="about-licenses"
              accessibilityLabel={tr("about.licenses")}
              onPress={() => openLink(LICENSES_URL)}
            />
          </View>
          <Button
            label={tr("about.github")}
            variant="outline"
            size="sm"
            leadingIcon="star"
            accessibilityLabel={tr("about.github")}
            onPress={() => openLink(GITHUB_REPOSITORY_URL)}
          />
        </View>
      </View>
    </ModalDialog>
  );
}
