import { cleanup, effect, Image, signal, Text, untracked, View, type JSX } from "nsh";
import {
  companionBusy, companionEnabled, externalCompanionAvailableHere, importReviewedCompanionPet,
  loadCompanionSettings, loadExternalCompanionPets, selectCompanionPet, selectedPet, setCompanionEnabled,
  type ExternalCompanionPet, type ExternalCompanionPetCatalog,
} from "../companionStore";
import { isCommandMissing } from "../externalImportStore";
import { tr } from "../i18n";
import { palette, radii, space, textStyle } from "../theme";
import { FloatingNotice, ModalDialog } from "../ui/overlays";
import { Badge, Button, InlineBanner } from "../ui/primitives";

function PetPreview(props: { candidate: ExternalCompanionPet }) {
  return <Image src={props.candidate.previewDataUrl} accessibilityLabel={props.candidate.pet.displayName}
    style={{ width: 64, height: 72, flexShrink: 0, objectFit: "contain" }} />;
}

function origin(candidate: ExternalCompanionPet): string {
  return tr(candidate.builtinId ? "settings.externalImports.pets.builtin" : "settings.externalImports.pets.custom");
}

export type ExternalPetCatalogSummary = {
  state: "idle" | "loading" | "ready" | "partial" | "unsupported" | "failed";
  count: number;
};

export function ExternalAppPets(props: {
  visible: boolean;
  refreshVersion: number;
  onManage: () => void;
  onBusyChange: (busy: boolean) => void;
  onSummaryChange: (summary: ExternalPetCatalogSummary) => void;
  renderCatalog: (content: JSX.Element) => JSX.Element;
}) {
  const catalog = signal<ExternalCompanionPetCatalog | null>(null);
  const review = signal<ExternalCompanionPet | null>(null);
  const busy = signal(false);
  const loading = signal(false);
  const status = signal<"idle" | "ready" | "unsupported" | "failed">("idle");
  const feedback = signal<"imported" | "failed" | null>(null);
  let loadTicket = 0;
  let operationTicket = 0;
  let requestedRefresh = -1;

  async function load() {
    const ticket = ++loadTicket;
    if (!externalCompanionAvailableHere()) return;
    loading.set(true);
    try {
      const next = await loadExternalCompanionPets();
      if (ticket !== loadTicket || !externalCompanionAvailableHere()) return;
      catalog.set(next);
      status.set(next ? "ready" : "unsupported");
    } catch (error) {
      if (ticket !== loadTicket || !externalCompanionAvailableHere()) return;
      status.set(isCommandMissing("list_agent_companion_pets", error) ? "unsupported" : "failed");
    } finally {
      if (ticket === loadTicket) loading.set(false);
    }
  }

  effect(() => {
    const supported = externalCompanionAvailableHere();
    const visible = props.visible;
    const refresh = props.refreshVersion;
    untracked(() => {
      if (supported) {
        // Catalog responses include image previews, so load them when the dialog is opened.
        if (visible && (requestedRefresh !== refresh || status() === "idle")) {
          requestedRefresh = refresh;
          void load();
          void loadCompanionSettings();
        }
      } else {
        requestedRefresh = -1;
        loadTicket += 1;
        operationTicket += 1;
        catalog.set(null);
        review.set(null);
        busy.set(false);
        loading.set(false);
        status.set("idle");
        feedback.set(null);
      }
    });
  });
  cleanup(() => { loadTicket += 1; operationTicket += 1; });
  effect(() => {
    const locked = busy() || review() !== null;
    untracked(() => props.onBusyChange(locked));
  });
  cleanup(() => props.onBusyChange(false));

  const ready = () => externalCompanionAvailableHere() && status() === "ready" && !loading();
  const canStart = () => ready() && !busy() && !companionBusy();
  const entries = () => externalCompanionAvailableHere() ? catalog()?.candidates ?? [] : [];
  effect(() => {
    const state = !externalCompanionAvailableHere() ? "unsupported" : loading() ? "loading" : status() === "ready"
      && catalog()?.diagnostics.length ? "partial" : status();
    const count = entries().length;
    untracked(() => props.onSummaryChange({ state, count }));
  });
  const close = () => { if (!busy()) review.set(null); };
  const isUsing = (item: ExternalCompanionPet) => Boolean(item.imported?.packagePath
    && companionEnabled() === true && selectedPet()?.packagePath === item.imported.packagePath);
  const petStatus = (item: ExternalCompanionPet) => {
    if (item.copyModified) return tr("settings.externalImports.pets.copyModified");
    if (item.sourceChanged) return tr("settings.externalImports.pets.sourceChanged");
    if (isUsing(item)) return tr("settings.externalImports.pets.using");
    return tr(item.imported ? "settings.externalImports.state.imported" : "settings.externalImports.state.ready");
  };
  const emptyLabel = () => {
    if (!externalCompanionAvailableHere()) return tr("settings.externalImports.pets.localOnly");
    if (loading() || status() === "idle") return tr("common.loading");
    if (status() === "unsupported") return tr("settings.externalImports.pets.unsupported");
    if (status() === "failed") return tr("settings.externalImports.pets.loadFailed");
    return tr("settings.externalImports.pets.empty");
  };

  async function run(action: (current: () => boolean) => Promise<void>) {
    if (!canStart()) return;
    const ticket = ++operationTicket;
    const current = () => operationTicket === ticket && externalCompanionAvailableHere();
    busy.set(true);
    feedback.set(null);
    try {
      await action(current);
    } catch {
      if (!current()) return;
      review.set(null);
      feedback.set("failed");
      await load();
    } finally {
      if (current()) busy.set(false);
    }
  }

  async function apply(candidate: ExternalCompanionPet) {
    await run(async current => {
      await importReviewedCompanionPet(candidate);
      if (!current()) return;
      review.set(null);
      feedback.set("imported");
      await load();
    });
  }

  async function activate(candidate: ExternalCompanionPet) {
    await run(async current => {
      const next = await loadExternalCompanionPets();
      if (!current()) return;
      const pet = next?.candidates.find(item => item.sourceKey === candidate.sourceKey)?.imported;
      if (!pet || pet.id !== candidate.imported?.id || pet.packagePath !== candidate.imported.packagePath) throw new Error("stale_pet_copy");
      if (!await selectCompanionPet(pet)) throw new Error("pet_selection_failed");
      if (!current()) return;
      if (companionEnabled() !== true && !await setCompanionEnabled(true)) throw new Error("pet_enable_failed");
      if (current()) catalog.set(next);
    });
  }

  return <If when={props.visible}>{() => props.renderCatalog(
    <View style={{ gap: space.md }}>
      <If when={feedback()}>{value => <FloatingNotice tone={value() === "imported" ? "success" : "warning"}
        message={tr(value() === "imported" ? "settings.externalImports.pets.imported" : "settings.externalImports.pets.failed")}
        onDismiss={() => feedback.set(null)} />}
      </If>
      <If when={loading() || entries().length === 0 || status() === "failed"}>
        <InlineBanner tone={status() === "failed" ? "warning" : "neutral"} message={emptyLabel()} />
      </If>
      <Each of={externalCompanionAvailableHere() ? catalog()?.diagnostics ?? [] : []}>
        {diagnostic => <InlineBanner tone="neutral" message={diagnostic()} />}
      </Each>
      <Each of={entries()} key={candidate => candidate.sourceKey}>{candidate =>
        <View testID={`external-pet-card-${candidate().sourceKey}`} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center",
          gap: space.md, padding: space.md, borderRadius: radii.md, borderWidth: 1, borderColor: palette().borderSubtle,
          backgroundColor: palette().surfaceSubtle }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, flexGrow: 1, flexBasis: 250, flexShrink: 1, minWidth: 0 }}>
            <PetPreview candidate={candidate()} />
            <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
              <Text style={{ ...textStyle("label"), numberOfLines: 1 }}>{candidate().pet.displayName}</Text>
              <Text style={{ ...textStyle("caption"), numberOfLines: 2 }}>{`${origin(candidate())} · ${candidate().pet.packagePath}`}</Text>
            </View>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", marginLeft: "auto", gap: space.sm }}>
            <Badge label={petStatus(candidate())} tone={candidate().copyModified || candidate().sourceChanged ? "warning"
              : isUsing(candidate()) ? "success" : "neutral"} />
            <If when={candidate().imported} else={<Button label={tr("settings.externalImports.import")} size="sm" variant="outline"
              accessibilityLabel={`external-pet-review-${candidate().sourceKey}`} disabled={!canStart()}
              onPress={() => { feedback.set(null); review.set(candidate()); }} />}>
              <Button label={tr(isUsing(candidate()) ? "settings.externalImports.pets.using" : "settings.externalImports.pets.use")}
                size="sm" variant="outline" accessibilityLabel={`external-pet-use-${candidate().sourceKey}`}
                disabled={!canStart() || isUsing(candidate())} onPress={() => void activate(candidate())} />
              <Button label={tr("settings.externalImports.manageCopy")} size="sm" variant="ghost"
                accessibilityLabel={`external-pet-manage-${candidate().sourceKey}`} disabled={busy()} onPress={props.onManage} />
            </If>
          </View>
        </View>
      }</Each>
      <If when={review()}>{candidate => <ModalDialog open title={tr("settings.externalImports.pets.reviewTitle")}
        accessibilityLabel="external-pet-review-dialog" onClose={close}
        hideCloseButton={busy()} closeOnEscape={!busy()} closeOnBackdropPress={!busy()}
        footer={<>
          <Button label={tr("common.cancel")} size="sm" variant="outline" disabled={busy()} onPress={close} />
          <Button label={tr("common.confirm")} size="sm" variant="primary" accessibilityLabel="external-pet-confirm"
            disabled={!canStart()} loading={busy()} onPress={() => void apply(candidate())} />
        </>}>
        <View style={{ gap: space.md }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
            <PetPreview candidate={candidate()} />
            <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
              <Text style={textStyle("label")}>{candidate().pet.displayName}</Text>
              <Text style={textStyle("caption")}>{origin(candidate())}</Text>
              <Text style={{ ...textStyle("mono"), userSelect: "text" }}>{candidate().pet.packagePath}</Text>
            </View>
          </View>
          <Text style={textStyle("body")}>{tr("settings.externalImports.pets.reviewDescription")}</Text>
        </View>
      </ModalDialog>}</If>
    </View>
  )}</If>;
}
