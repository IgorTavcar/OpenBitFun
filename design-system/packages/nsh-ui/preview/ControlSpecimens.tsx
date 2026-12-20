import { signal, View } from "nsh";
import * as ui from "../src/index";
import { space } from "../src/appearance";
import type { SpecimenLabels, SpecimenRenderer } from "./SpecimenLabels";

function SettingsForm(props: { labels: SpecimenLabels }) {
  const name = signal("OpenBitFun");
  return <ui.FormSection title={props.labels.appearance} description={props.labels.description} controlWidth={180}>
    <ui.FieldRow label={props.labels.project}>
      <ui.FieldSurface style={{ flex: 1 }}>
        <ui.FieldInput accessibilityLabel={props.labels.project} value={name()} onChange={event => name.set(event.value)}
          style={{ flex: 1, minHeight: space(8) }} />
      </ui.FieldSurface>
    </ui.FieldRow>
  </ui.FormSection>;
}

function AccessibleFieldSample(props: { labels: SpecimenLabels }) {
  const name = signal("OpenBitFun");
  return <ui.Stack gap={space(2)} align="start">
    <ui.TextLabel>{props.labels.project}</ui.TextLabel>
    <ui.FieldAccessibilityProvider label={props.labels.project}>
      <ui.Field value={name()} onChange={name.set} />
    </ui.FieldAccessibilityProvider>
  </ui.Stack>;
}

function ChoiceSample(props: { labels: SpecimenLabels; radio?: boolean }) {
  const selected = signal("appearance");
  const options = () => [
    { value: "appearance", label: props.labels.appearance },
    { value: "notifications", label: props.labels.notifications },
  ];
  if (props.radio) return <ui.RadioOptions label={props.labels.settings} items={options()} value={selected()} onChange={selected.set}>
    {option => <ui.Stack direction="horizontal" align="center" gap={space(2)}>
      <ui.ChoiceMark kind="radio" checked={selected() === option().value} />
      <ui.TextLabel>{option().label}</ui.TextLabel>
    </ui.Stack>}
  </ui.RadioOptions>;
  return <ui.OptionRow label={props.labels.appearance} selected={selected() === "appearance"}
    onPress={() => selected.set(selected() === "appearance" ? "notifications" : "appearance")}>
    <ui.Stack direction="horizontal" align="center" gap={space(2)}>
      <ui.ChoiceMark kind="checkbox" checked={selected() === "appearance"} />
      <ui.TextLabel>{props.labels.appearance}</ui.TextLabel>
    </ui.Stack>
  </ui.OptionRow>;
}

function RangeSample(props: { label: string }) {
  const value = signal(60);
  return <ui.Stack gap={space(2)} style={{ minWidth: 160, maxWidth: 300 }}>
    <ui.TextLabel>{props.label}: {value()}%</ui.TextLabel>
    <ui.RangeSlider accessibilityLabel={props.label} value={value()} min={0} max={100} step={5} onChange={value.set}
      color={ui.token("color.accent.default")} trackColor={ui.token("color.surface.subtle")} radius={ui.sizeToken("radius.pill")} />
  </ui.Stack>;
}

function CardParts(props: { labels: SpecimenLabels }) {
  const saved = signal(false);
  return <ui.Card appearance="raised" label={props.labels.settings} style={{ width: "100%", maxWidth: 360 }}>
    <ui.CardHeader title={props.labels.appearance} description={props.labels.description} leading={<ui.Icon name="palette" size={18} />} />
    <ui.CardMedia highlight="accent" label="OpenBitFun"><ui.OpenBitFunMark size={44} /></ui.CardMedia>
    <ui.CardBody><ui.TextLabel tone="secondary">{props.labels.project} · OpenBitFun</ui.TextLabel></ui.CardBody>
    <ui.CardFooter><ui.Button label={saved() ? props.labels.close : props.labels.confirm} variant="primary"
      onPress={() => saved.update(value => !value)} /></ui.CardFooter>
  </ui.Card>;
}

function AppearanceCardSample(props: { labels: SpecimenLabels }) {
  const active = signal(false);
  return <ui.AppearancePreviewCard title={props.labels.appearance} description={props.labels.description}
    action={<ui.Button label={active() ? props.labels.close : props.labels.open} variant="outline"
      onPress={() => active.update(value => !value)} />} />;
}

function ThemeSample(props: { labels: SpecimenLabels; provider: "design" | "root" | "context" }) {
  const appearance = () => {
    const current = ui.useAppearance();
    return {
      ...current,
      tokens: { ...current.tokens, "component.button.primaryBackground": ui.token("color.accent.default", current) },
    };
  };
  const pressed = signal(false);
  const sample = () => <ui.Button label={pressed() ? props.labels.confirm : props.labels.appearance}
    variant="primary" onPress={() => pressed.update(value => !value)} />;
  switch (props.provider) {
    case "design": return <ui.DesignSystemProvider appearance={appearance()}>{sample()}</ui.DesignSystemProvider>;
    case "root": return <ui.ThemeRoot appearance={appearance()}>{sample()}</ui.ThemeRoot>;
    case "context": return <ui.UiTheme.Provider value={appearance()}>{sample()}</ui.UiTheme.Provider>;
  }
}

const settingsForm: SpecimenRenderer = labels => <SettingsForm labels={labels} />;
const cardParts: SpecimenRenderer = labels => <CardParts labels={labels} />;

export const controlSpecimens = {
  FieldAccessibilityProvider: labels => <AccessibleFieldSample labels={labels} />,
  FieldRow: settingsForm,
  FormSection: settingsForm,
  FieldInput: settingsForm,
  FieldSurface: settingsForm,
  DataGrid: labels => <ui.DataGrid
    columns={[{ key: "file", title: labels.project, width: 145 }, { key: "status", title: labels.settings, grow: 1 }]}
    data={[{ file: "README.md", status: labels.local }, { file: "App.tsx", status: labels.appearance }]}
    style={{ width: "100%", maxWidth: 360, height: 124 }} />,
  DataTable: labels => <ui.DataTable columns={[labels.project, labels.settings]}
    rows={[["README.md", labels.local], ["App.tsx", labels.appearance]]} />,
  LayersPlusIcon: labels => <ui.LayersPlusIcon label={labels.open} size={22} />,
  SessionIcon: labels => <ui.SessionIcon label={labels.session} size={22} />,
  DesignSystemProvider: labels => <ThemeSample labels={labels} provider="design" />,
  ThemeRoot: labels => <ThemeSample labels={labels} provider="root" />,
  UiTheme: labels => <ThemeSample labels={labels} provider="context" />,
  Glyph: labels => <View role="image" accessibilityLabel={labels.search}><ui.Glyph paths="search" size={22} tone="accent" /></View>,
  TextLabel: labels => <ui.Stack gap={space(2)}>
    <ui.TextLabel heading={3}>{labels.appearance}</ui.TextLabel>
    <ui.TextLabel tone="secondary">{labels.description}</ui.TextLabel>
    <ui.TextLabel mono>README.md</ui.TextLabel>
  </ui.Stack>,
  ProgressBar: labels => <View style={{ width: "100%", maxWidth: 300 }}><ui.ProgressBar accessibilityLabel={labels.appearance}
    value={60} height={space(2)} radius={ui.sizeToken("radius.pill")} color={ui.token("color.accent.default")}
    trackColor={ui.token("color.surface.subtle")} /></View>,
  RangeSlider: labels => <RangeSample label={labels.appearance} />,
  OptionRow: labels => <ChoiceSample labels={labels} />,
  RadioOptions: labels => <ChoiceSample labels={labels} radio />,
  ChoiceMark: labels => <ChoiceSample labels={labels} />,
  AlertSurface: labels => <ui.AlertSurface title={labels.notifications} message={labels.description} tone="info" icon="info" />,
  CardSurface: labels => <ui.CardSurface appearance="raised"><ui.TextLabel>{labels.appearance}</ui.TextLabel></ui.CardSurface>,
  Link: labels => <ui.Link href="https://github.com/GCWing/OpenBitFun" label={labels.open}>
    <ui.TextLabel tone="accent">OpenBitFun</ui.TextLabel>
  </ui.Link>,
  Stack: labels => <ui.Stack direction="horizontal" align="center" gap={space(3)}>
    <ui.StatusPill label={labels.appearance} /><ui.StatusPill label={labels.notifications} />
  </ui.Stack>,
  SkeletonBlock: () => <ui.Stack gap={space(2)}><ui.SkeletonBlock width={180} height={14} />
    <ui.SkeletonBlock width={112} height={12} /></ui.Stack>,
  AvatarGroup: labels => <ui.AvatarGroup label={labels.session}>
    <ui.Avatar name="Lin" /><ui.Avatar name="Ma" /><ui.Avatar name="Wei" />
  </ui.AvatarGroup>,
  CardHeader: cardParts,
  CardBody: cardParts,
  CardMedia: cardParts,
  CardFooter: cardParts,
  AppearancePreviewCard: labels => <AppearanceCardSample labels={labels} />,
  OverflowText: labels => <ui.OverflowText style={{ width: 156 }} overflowStyle="ellipsis"
    title={labels.description}>{labels.description}</ui.OverflowText>,
  ChangeCount: () => <ui.Stack direction="horizontal" gap={space(3)}>
    <ui.ChangeCount additions={12} deletions={4} variant="badge" />
    <ui.ChangeCount additions={12} deletions={4} variant="inline" />
  </ui.Stack>,
  CharacterArt: () => <ui.CharacterArt id={ui.characterIds[0]} size={96} />,
  OutlineMark: () => <ui.OutlineMark size={88} ink={ui.token("color.content.primary")} active={false} />,
  FlowMark: () => <ui.FlowMark size={88} ink={ui.token("color.content.primary")} />,
  VoiceParticleMark: () => <ui.VoiceParticleMark size={100} ink={ui.token("color.accent.default")} />,
} satisfies Record<string, SpecimenRenderer>;
