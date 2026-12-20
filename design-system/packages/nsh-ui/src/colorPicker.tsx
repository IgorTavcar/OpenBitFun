import { Canvas, PanResponder, Path2D, signal, View, type GestureResponderEvent, type InputRef, type KeyEvent } from "nsh";
import { Button, Field, IconButton } from "./controls";
import { Glyph, token, useAppearance } from "./appearance";
import { colorPetals, hexToHsl, hslToHex, isColorHex, lightnessFromPoint, lightnessPoint, type HslColor } from "../../ui/src/components/ColorPicker/color";

const startingColor = { hue: 45, saturation: 90, lightness: 60 };
export const colorPickerInitialHex = hslToHex(startingColor);
const edit = ["m4 16-1 5 5-1L21 7l-4-4zM14 6l4 4"];
const check = ["m5 12 4 4L19 6"];
const petals = colorPetals.map((color, index) => {
  const inner = index >= 12;
  const angle = (-90 + (inner ? index - 12 : index) * (inner ? 60 : 30)) * Math.PI / 180;
  const radius = index === 18 ? 0 : inner ? 16 : 28;
  return { color, hex: hslToHex(color), x: (50 + radius * Math.cos(angle)) / 100, y: (50 + radius * Math.sin(angle)) / 100 };
});
const a = lightnessPoint(100), b = lightnessPoint(0);
const arc = `M ${a.x} ${a.y} A 166 166 0 0 1 ${b.x} ${b.y}`;
const sliderKeys = ["arrowup", "arrowright", "arrowdown", "arrowleft", "pageup", "pagedown", "home", "end"] as const;

export function ColorPicker(props: { value: string; onChange: (value: string) => void; initialOpen?: boolean; disabled?: boolean;
  labels: { color: string; palette: string; edit: string; apply: string; lightness: string } }) {
  const expanded = signal(Boolean(props.initialOpen));
  const editing = signal(false);
  const composing = signal(false);
  const size = signal(336);
  const hsl = signal(isColorHex(props.value) ? hexToHsl(props.value) : startingColor);
  const hex = () => hslToHex(hsl());
  const radius = () => Number.parseFloat(token("radius.pill"));
  const width = () => size() / 336;
  const thumb = () => lightnessPoint(hsl().lightness);
  const wheel = () => 280 * width();
  const diameter = () => 56 * width();
  const height = () => Number.parseFloat(token("control.height.lg"));
  let field: InputRef | null | undefined;
  let skipBlur = false;
  function commit() {
    let value = props.value.trim().replace(/^#/, "");
    if (/^[\da-f]{3}$/i.test(value)) value = [...value].map(character => character + character).join("");
    const next = "#" + value.toUpperCase();
    if (!isColorHex(next)) return false;
    if (next !== props.value) {
      hsl.set(hexToHsl(next));
      props.onChange(next);
    }
    editing.set(false);
    return true;
  }
  function finishEdit() { if (commit()) { skipBlur = true; field?.blur(); } }
  function pick(next: HslColor) {
    hsl.set(next);
    props.onChange(hslToHex(next));
  }
  function lightness(value: number) { pick({ ...hsl(), lightness: Math.max(0, Math.min(100, value)) }); }
  function keyLightness(event: KeyEvent) {
    const delta = event.modifiers.shift ? 10 : 1;
    const base = hsl().lightness;
    const values: Record<string, number> = { ArrowUp: base + delta, ArrowRight: base + delta, ArrowDown: base - delta, ArrowLeft: base - delta,
      PageUp: base + 10, PageDown: base - 10, Home: 0, End: 100 };
    const next = values[event.key];
    if (typeof next === "number") lightness(next);
  }
  function point(event: GestureResponderEvent) {
    const scale = width();
    if (scale > 0 && !props.disabled) lightness(lightnessFromPoint(265 + event.nativeEvent.locationX / scale, event.nativeEvent.locationY / scale));
  }
  const pan = PanResponder.create({
    onStartShouldSetPanResponder: () => !props.disabled,
    onMoveShouldSetPanResponder: () => !props.disabled,
    onPanResponderGrant: point, onPanResponderMove: point,
  });
  const paint = () => ({ backgroundColor: hex(), borderWidth: 2, borderColor: token("color.surface.panel"), borderRadius: radius(), boxShadow: token("shadow.sm") });

  return <View style={{ width: "100%", maxWidth: 336, minWidth: 0, alignItems: "center", gap: 16, opacity: props.disabled ? 0.5 : 1 }}
    captureKeys={(editing() || expanded()) && !composing() ? ["escape"] : undefined} onKeyDown={event => {
      if (event.key !== "Escape" || composing()) return;
      if (editing()) {
        skipBlur = true;
        props.onChange(hex());
        editing.set(false);
        field?.blur();
      } else if (expanded()) expanded.set(false);
    }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12, width: "100%", minWidth: 0 }}>
      <Button label={props.labels.palette} onPress={() => expanded.update(value => !value)} expanded={expanded()}
        disabled={props.disabled} variant="quiet" style={{ ...paint(), width: height(), height: height(), minHeight: height(), paddingHorizontal: 0 }}
        hoverStyle={{ backgroundColor: hex(), transform: [{ scale: 1.06 }] }}><View /></Button>
      <Field label={props.labels.color} placeholder="#RRGGBB" value={props.value} onChange={value => {
        props.onChange(value.toUpperCase());
        if (isColorHex(value)) hsl.set(hexToHsl(value));
      }} onSubmit={finishEdit} onFocus={() => editing.set(true)} onComposition={composing.set} onBlur={() => {
        if (!skipBlur) commit();
        skipBlur = false;
        editing.set(false);
      }} inputRef={ref => { field = ref; }} maxLength={7} invalid={!isColorHex(props.value)} disabled={props.disabled}
        style={{ width: 176, maxWidth: "70%", minHeight: height(), borderRadius: radius(), boxShadow: token("shadow.sm") }}
        inputStyle={{ textAlign: "center", fontFamily: useAppearance().monospace, fontSize: Number.parseFloat(token("type.code.md.fontSize")) }}
        suffix={<IconButton label={editing() ? props.labels.apply : props.labels.edit} paths={editing() ? check : edit} disabled={props.disabled}
          onPress={() => { if (editing()) finishEdit(); else { field?.focus(); field?.setSelection(0, props.value.length); } }} />} />
    </View>
    <If when={expanded() && !props.disabled}>
      <View role="group" accessibilityLabel={props.labels.palette} style={{ width: "100%", minWidth: 0, aspectRatio: 1.2 }}
        onLayout={event => size.set(event.bounds.size.width)}>
        <View style={{ width: wheel(), height: wheel(), borderRadius: radius(), backgroundColor: hex(), boxShadow: token("shadow.base") }}>
          <View style={{ position: "absolute", top: "7%", left: "7%", width: "86%", height: "86%", borderRadius: radius(),
            backgroundColor: `color-mix(in srgb, ${hex()} 12%, ${token("color.surface.panel")})` }} />
          <Each of={petals} key={petal => petal.hex}>{petal => <Button label={petal().hex} selected={hex() === petal().hex}
            onPress={() => pick(petal().color)} variant="quiet" style={{ position: "absolute", width: diameter(), height: diameter(), minHeight: diameter(),
              paddingHorizontal: 0, borderWidth: 1, borderColor: token(hex() === petal().hex ? "color.content.primary" : "color.border.subtle"),
              borderRadius: radius(), left: petal().x * wheel() - diameter() / 2, top: petal().y * wheel() - diameter() / 2,
              backgroundColor: petal().hex, boxShadow: token("shadow.sm") }} hoverStyle={{ backgroundColor: petal().hex, transform: [{ scale: 1.1 }] }}>
            <View />
          </Button>}</Each>
        </View>
        <Canvas accessibilityElementsHidden style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", pointerEvents: "none" }}
          draw={ctx => {
            ctx.scale(width(), width());
            const gradient = ctx.createLinearGradient(0, a.y, 0, b.y);
            gradient.addColorStop(0, hslToHex({ ...hsl(), lightness: 100 }));
            gradient.addColorStop(0.5, hslToHex({ ...hsl(), lightness: 50 }));
            gradient.addColorStop(1, hslToHex({ ...hsl(), lightness: 0 }));
            ctx.strokeStyle = gradient;
            ctx.lineWidth = 20;
            ctx.lineCap = "round";
            ctx.stroke(new Path2D(arc));
          }} />
        <View {...pan.panHandlers} focusable role="adjustable" accessibilityLabel={props.labels.lightness}
          accessibilityValue={{ min: 0, max: 100, now: Math.round(hsl().lightness) }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={event => {
            if (event.actionName === "increment") lightness(hsl().lightness + 1);
            if (event.actionName === "decrement") lightness(hsl().lightness - 1);
          }} captureKeys={[...sliderKeys, ...sliderKeys.slice(0, 4).map(key => `shift+${key}`)]} onKeyDown={keyLightness}
          style={{ position: "absolute", top: 0, bottom: 0, left: 265 * width(), right: 0, cursor: "ns-resize" }}
          focusVisibleStyle={{ outlineColor: token("color.focus.ring"), outlineWidth: 2, borderRadius: radius() }} />
        <View accessibilityElementsHidden style={{ ...paint(), position: "absolute", pointerEvents: "none", width: 30 * width(), height: 30 * width(),
          left: (thumb().x - 15) * width(), top: (thumb().y - 15) * width() }} />
      </View>
    </If>
  </View>;
}
