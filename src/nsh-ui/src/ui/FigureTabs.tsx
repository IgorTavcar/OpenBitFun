import { computed, signal, Text, View } from "nsh";
import { Radio, RadioGroup } from "nsh/base";
import { numberFormatterAtLocale } from "../../../shared/i18n/formatNumber";
import { createFigureWidgetReader } from "../figureReaderStore";
import { currentLocale, tr } from "../i18n";
import { palette, radii, space, textStyle, uiFontWeight } from "../theme";
import { ChoiceCheckbox, ChoiceIndicator } from "./ChoiceIndicator";
import { FigureFlowDiagram, FigureOutline } from "./FigureFlowGuide";
import { DataTable } from "./DataTable";
import { figurePaint } from "./figurePaint";
import type { FigureWidget } from "./figurePreviewDocument";
import { SelectDropdown } from "./overlays";
import { Button, focusRingStyle, TextField } from "./primitives";
import { ProgressBar } from "./ProgressBar";
import { RangeSlider } from "./RangeSlider";
import { TabGroup } from "./TabGroup";

type Panel = FigureWidget<"tabs">["data"]["panels"][number];
type Field = NonNullable<Panel["fields"]>[number];
type Reader = ReturnType<typeof createFigureWidgetReader>;

function numericValue(field: { min: number; max: number }, value: string) {
  const parsed = Number(value);
  return value.trim() !== "" && Number.isFinite(parsed) && parsed >= field.min && parsed <= field.max;
}

function fieldValue(field: Field, raw?: string): string {
  if ("options" in field) return raw !== undefined && field.options.includes(raw) ? raw : field.options[0];
  if (field.type === "text") return raw?.slice(0, 2048) ?? field.value;
  if (field.type === "checkbox") return raw === "true" || raw === "false" ? raw : String(field.value);
  return raw !== undefined && numericValue(field, raw) ? raw : String(field.value);
}

function FigureField(props: {
  field: Field;
  value: string;
  id: string;
  format: (value: number) => string;
  onChange: (value: string) => void;
}) {
  const field = props.field;
  if ("options" in field) {
    if (field.type === "radio") {
      return (
        <View style={{ gap: space.xs }}>
          <Text style={textStyle("body")}>{field.label}</Text>
          <RadioGroup accessibilityLabel={field.label} style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Each of={field.options} key={(_, index) => index}>
              {option => (
                <Radio accessibilityLabel={option()} checked={props.value === option()}
                  focusVisibleStyle={focusRingStyle()} onChange={() => props.onChange(option())}
                  style={{ flexDirection: "row", alignItems: "center", gap: space.xs, borderRadius: radii.xs }}>
                  <ChoiceIndicator kind="radio" checked={props.value === option()} />
                  <Text style={textStyle("body")}>{option()}</Text>
                </Radio>
              )}
            </Each>
          </RadioGroup>
        </View>
      );
    }
    const options = field.options.map(value => ({ value, label: value }));
    return (
      <View style={{ gap: space.xs, alignItems: "flex-start" }}>
        <Text style={textStyle("body")}>{field.label}</Text>
        <SelectDropdown testID={props.id} accessibilityLabel={field.label} size="sm"
          value={props.value} options={options} onChange={props.onChange} />
      </View>
    );
  }
  if (field.type === "checkbox") {
    return (
      <ChoiceCheckbox testID={props.id} accessibilityLabel={field.label} checked={props.value === "true"}
        onChange={checked => props.onChange(String(checked))}>
        <Text style={textStyle("body")}>{field.label}</Text>
      </ChoiceCheckbox>
    );
  }
  if (field.type === "text") {
    return <TextField label={field.label} testID={props.id} value={props.value} onChange={value => props.onChange(value.slice(0, 2048))} />;
  }
  if (field.type === "number") {
    const draft = signal<string>();
    return <TextField label={field.label} testID={props.id} content="number" value={draft() ?? props.value}
      onChange={value => {
        draft.set(value);
        if (numericValue(field, value)) props.onChange(value);
      }}
      onBlur={() => draft.set(undefined)} />;
  }
  const drag = signal<number>();
  const value = () => drag() ?? Number(props.value);
  return (
    <View style={{ gap: space.xs }}>
      <Text style={textStyle("body")}>{field.label} {props.format(value())}</Text>
      <RangeSlider testID={props.id} accessibilityLabel={field.label} value={value()} min={field.min} max={field.max}
        step={field.step} color={figurePaint().info} onChange={drag.set}
        onCommit={value => {
          drag.set(undefined);
          props.onChange(String(value));
        }} />
    </View>
  );
}

function FigurePanel(props: {
  panel: Panel;
  index: number;
  multi: boolean;
  reader: Reader;
  width: number;
  onFollowUp?: (message: string) => void;
}) {
  const variantKey = `variant/${props.index}`;
  const fieldKey = (index: number) => `${props.index}/${index}`;
  const format = computed(() => numberFormatterAtLocale(currentLocale()));
  const value = (field: Field, index: number) => fieldValue(field, props.reader.state()[fieldKey(index)]);
  const choices = () => props.panel.variants;
  const activeChoice = () => {
    const selected = Number(props.reader.state()[variantKey] ?? 0);
    return Number.isInteger(selected) && choices()?.[selected] ? selected : 0;
  };
  const variant = () => choices()?.[activeChoice()];
  const nodes = () => variant()?.nodes ?? props.panel.nodes;
  const changesDiagram = () => choices()?.some(choice => choice.nodes);
  const rows = computed(() => props.panel.rows?.map(row =>
    row.map(value => typeof value === "number" ? format()(value) : String(value ?? "—"))) ?? []);

  function followUp() {
    if (!props.panel.followUp) return;
    const fields = (props.panel.fields ?? []).map((field, index) => `${field.label} = ${value(field, index)}`);
    props.onFollowUp?.([props.panel.followUp, props.panel.title, ...fields].join("\n"));
  }

  return (
    <View role={props.multi ? "tabpanel" : "group"} accessibilityLabel={props.panel.title}
      style={{ alignSelf: "stretch", gap: 10.4 }}>
      <If when={props.panel.text}>{text => <Text style={{ ...textStyle("body"), userSelect: "text" }}>{text()}</Text>}</If>
      <If when={changesDiagram() ? undefined : nodes()}>
        {diagram => <FigureFlowDiagram nodes={diagram()} width={props.width} />}
      </If>
      <If when={props.panel.outline}>{outline => <FigureOutline outline={outline()} width={props.width} />}</If>
      <If when={choices()}>
        {items => (
          <RadioGroup accessibilityLabel={props.panel.title}
            style={{ flexDirection: "row", flexWrap: "wrap", gap: 7.2, marginVertical: 6.4 }}>
            <Each of={items()} key={(_, index) => index}>
              {(item, index) => {
                const selected = () => activeChoice() === index();
                return (
                  <Radio accessibilityLabel={item().label} checked={selected()} focusVisibleStyle={focusRingStyle()}
                    testID={`figure-variant-${index()}`} onChange={() => props.reader.update({ [variantKey]: String(index()) })}
                    style={{ borderWidth: 1, borderRadius: radii.sm, paddingVertical: space.xs, paddingHorizontal: space.sm,
                      borderColor: selected() ? figurePaint().info : palette().border,
                      backgroundColor: selected() ? figurePaint().info : "transparent" }}
                    hoverStyle={{ backgroundColor: selected() ? figurePaint().info : palette().panelHover }}>
                    <Text style={{ ...textStyle("label", { color: selected() ? figurePaint().canvas : palette().text }),
                      fontWeight: uiFontWeight("600") }}>{item().label}</Text>
                  </Radio>
                );
              }}
            </Each>
          </RadioGroup>
        )}
      </If>
      <If when={variant()}>
        {choice => (
          <View accessibilityLiveRegion="polite" style={{ gap: 4.8 }}>
            <If when={changesDiagram() ? nodes() : undefined}>{diagram => <FigureFlowDiagram nodes={diagram()} width={props.width} />}</If>
            <If when={choice().steps}>
              {steps => (
                <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("600"), userSelect: "text" }}>{steps().join(" → ")}</Text>
              )}
            </If>
            <If when={choice().detail}>
              {detail => <Text style={{ ...textStyle("body", { color: palette().textSecondary }), userSelect: "text" }}>{detail()}</Text>}
            </If>
          </View>
        )}
      </If>
      <If when={props.panel.progress}>
        {progress => (
          <View style={{ gap: space.xs }}>
            <Text style={textStyle("body")}>{progress().label} · {format()(progress().value)} / {format()(progress().max)}</Text>
            <ProgressBar accessibilityLabel={progress().label} value={progress().value / progress().max * 100}
              trackColor={palette().border} color={figurePaint().info} />
          </View>
        )}
      </If>
      <If when={props.panel.columns}>{columns => <DataTable columns={columns()} rows={rows()} />}</If>
      <Each of={props.panel.fields ?? []} key={(_, index) => index}>
        {(field, index) => (
          <FigureField field={field()} value={value(field(), index())} id={`figure-panel-field-${index()}`}
            format={format()} onChange={value => props.reader.update({ [fieldKey(index())]: value })} />
        )}
      </Each>
      <If when={!!(props.panel.followUp && props.onFollowUp)}>
        <Button testID="figure-native-follow-up" size="sm" variant="secondary" label={tr("chat.figures.followUp")}
          style={{ alignSelf: "flex-start" }} onPress={followUp} />
      </If>
    </View>
  );
}

export function FigureTabs(props: { figure: FigureWidget<"tabs">; showCaption: boolean; onFollowUp?: (message: string) => void }) {
  const reader = createFigureWidgetReader(props.figure.readerKey, props.figure.initial);
  const width = signal(525);
  const panels = () => props.figure.data.panels;
  const active = () => {
    const index = Number(reader.state().tab ?? 0);
    return Number.isSafeInteger(index) ? Math.max(0, Math.min(panels().length - 1, index)) : 0;
  };
  const tabs = computed(() => panels().map((panel, index) =>
    ({ value: String(index), label: panel.title, testID: `figure-panel-tab-${index}` })));
  return (
    <View testID="native-figure-tabs"
      style={{alignSelf: "stretch", minWidth: 0, backgroundColor: figurePaint().canvas, borderRadius: radii.md, padding: space.sm }}>
      <View style={{ gap: space.sm }} onLayout={event => width.set(event.bounds.size.width)}>
        <If when={props.showCaption}><Text style={textStyle("sectionTitle")}>{props.figure.title}</Text></If>
        <If when={props.figure.data.description}>
          {description => <Text style={textStyle("body", { color: palette().textSecondary })}>{description()}</Text>}
        </If>
        <If when={tabs().length > 1}>
          <TabGroup items={tabs()} value={String(active())} variant="quiet" wrap size="sm"
            accessibilityLabel={props.figure.title} onChange={tab => reader.update({ tab })} />
        </If>
        <Each of={[active()]} key={index => index}>
          {index => (
            <FigurePanel panel={panels()[index()]} index={index()} multi={panels().length > 1} reader={reader}
              width={width()} onFollowUp={props.onFollowUp} />
          )}
        </Each>
        <If when={reader.failed()}>
          <Text accessibilityLiveRegion="polite" style={textStyle("body")}>{tr("chat.figures.saveFailed")}</Text>
        </If>
      </View>
    </View>
  );
}
