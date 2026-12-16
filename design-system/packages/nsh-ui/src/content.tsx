import { cleanup, createAnimatedValue, effect, Image, lifecycle, reduceMotion, Scroll, signal, Text, View,
  type ImageProps, type JSX, type ScrollProps, type ScrollRef, type StyleProp, type TextStyle, type ViewProps, type ViewStyle } from "nsh";
import { sizeToken, space, TextLabel, token, useAppearance, uiFontWeight } from "./appearance";
import { desktopWheelLineHeight } from "./motion";
import { cardFrameStyle } from "./surfaces";

type SurfaceStyle = StyleProp<ViewStyle>;

export function Stack(props: { direction?: "horizontal" | "vertical"; gap?: number; align?: "start" | "end" | "center" | "stretch";
  justify?: "start" | "end" | "center" | "between"; wrap?: boolean; children?: JSX.Element; style?: SurfaceStyle }) {
  const align = () => props.align === "start" ? "flex-start" : props.align === "end" ? "flex-end" : props.align ?? "stretch";
  const justify = () => props.justify === "end" ? "flex-end" : props.justify === "between" ? "space-between" : props.justify === "center" ? "center" : "flex-start";
  return <View style={[{ flexDirection: props.direction === "horizontal" ? "row" : "column",
    gap: space(props.gap ?? 3), alignItems: align(), justifyContent: justify(), flexWrap: props.wrap ? "wrap" : "nowrap",
    minWidth: 0 }, props.style]}>{props.children}</View>;
}

export function SkeletonBlock(props: { width?: ViewStyle["width"]; height?: number; borderRadius?: number; color?: string; style?: SurfaceStyle }) {
  return <View accessibilityElementsHidden style={[{ width: props.width ?? "100%", height: props.height ?? sizeToken("control.icon.sizeSm"),
    borderRadius: props.borderRadius ?? sizeToken("radius.xs"), borderCurve: "continuous",
    backgroundColor: props.color ?? token("color.surface.tertiary"), pointerEvents: "none",
  }, props.style]} />;
}

export function Avatar(props: {
  src?: ImageProps["src"]; label?: string; name?: string; size?: number; shape?: "circle" | "square";
  children?: JSX.Element; style?: SurfaceStyle;
}) {
  const size = () => props.size ?? 32;
  const radius = () => props.shape === "square" ? sizeToken("radius.md") : sizeToken("radius.pill");
  const initials = () => (props.name ?? props.label ?? "").trim().split(/\s+/u).slice(0, 2)
    .map(word => Array.from(word)[0] ?? "").join("").toUpperCase();
  const broken = signal<ImageProps["src"]>();
  return <View role={props.label ? "image" : undefined} accessibilityLabel={props.label}
    style={[{ width: size(), height: size(), borderRadius: radius(), flexShrink: 0, overflow: "hidden",
      alignItems: "center", justifyContent: "center", backgroundColor: token("color.surface.tertiary") }, props.style]}>
    <If when={props.src && props.src !== broken()} else={props.children ??
      <Text adjustsFontSizeToFit style={{ fontFamily: useAppearance().fontFamily, fontSize: size() * 0.38,
        fontWeight: uiFontWeight("600"), color: token("color.content.secondary"), numberOfLines: 1,
        maxWidth: "100%", maxHeight: "100%" }}>{initials()}</Text>}>
      <Image src={props.src!} onError={() => broken.set(props.src)} style={{ width: size(), height: size(), borderRadius: radius(), objectFit: "cover" }} />
    </If>
  </View>;
}

export function AvatarGroup(props: { children: JSX.Element; label?: string; overlap?: number }) {
  return <View role="group" accessibilityLabel={props.label} style={{ flexDirection: "row", alignItems: "center", gap: -(props.overlap ?? 6) }}>
    {props.children}
  </View>;
}

export function Card(props: { appearance?: "raised" | "subtle" | "plain"; padding?: number; gap?: number;
  radius?: number; border?: "default" | "subtle" | "none"; clip?: boolean;
  children?: JSX.Element; style?: SurfaceStyle; testID?: string; label?: string }) {
  return <View testID={props.testID} accessibilityLabel={props.label} style={[{ minWidth: 0, padding: props.padding ?? sizeToken("layout.card.paddingMd"),
    gap: props.gap ?? sizeToken("layout.card.gapMd"),
    ...cardFrameStyle({ radius: props.radius, surface: props.appearance === "plain" ? "transparent" : props.appearance,
      border: props.border ?? (props.appearance === "plain" ? "none" : "subtle") }),
    overflow: props.clip ? "hidden" : undefined,
  }, props.style]}>{props.children}</View>;
}

export function CardHeader(props: { title?: string; description?: string; leading?: JSX.Element; action?: JSX.Element;
  contentAlign?: "start" | "center"; children?: JSX.Element; style?: SurfaceStyle; contentGap?: number }) {
  return <View style={[{ flexDirection: "row", alignItems: props.contentAlign === "center" ? "center" : "flex-start",
    gap: sizeToken("layout.card.headerGap"), minWidth: 0 }, props.style]}>
    {props.leading}
    <View style={{ flex: 1, minWidth: 0, gap: props.contentGap ?? sizeToken("layout.card.titleDescriptionGap") }}>
      <If when={props.title}>{title => <TextLabel heading={3} weight="600">{title()}</TextLabel>}</If>
      <If when={props.description}>{text => <TextLabel size={13} tone="secondary">{text()}</TextLabel>}</If>
      {props.children}
    </View>
    {props.action}
  </View>;
}

export function CardBody(props: { children: JSX.Element; align?: "start" | "center"; style?: SurfaceStyle }) {
  return <View style={[{ minWidth: 0, alignItems: props.align === "center" ? "center" : "stretch" }, props.style]}>{props.children}</View>;
}

export function CardMedia(props: {
  children?: JSX.Element; src?: ImageProps["src"]; label?: string; highlight?: "accent"; style?: SurfaceStyle;
}) {
  const glowColor = () => token("color.accent.default");
  return <View style={[{ position: "relative", minWidth: 0, minHeight: sizeToken("layout.card.mediaMinBlockSize"), overflow: "hidden",
    alignItems: "center", justifyContent: "center", backgroundColor: token("color.surface.scene"),
  }, props.style]}>
    <If when={props.highlight === "accent"}>
      <View accessibilityElementsHidden style={{
        position: "absolute", left: 0, top: 0, width: "100%", height: "100%", pointerEvents: "none",
        opacity: 0.1,
        backgroundImage: `radial-gradient(circle farthest-corner at 68% 22%, ${glowColor()} 0%, transparent 55%)`,
      }} />
    </If>
    <If when={props.src} else={props.children}>
      <Image src={props.src!} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}
        style={{ width: "100%", height: "100%", objectFit: "cover" }} />
    </If>
  </View>;
}

export function CardFooter(props: { children: JSX.Element; style?: SurfaceStyle }) {
  return <View style={[{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end",
    minWidth: 0, gap: sizeToken("layout.card.footerGap") }, props.style]}>{props.children}</View>;
}

export function PageHeader(props: { title: string; description?: string; leading?: JSX.Element; action?: JSX.Element;
  level?: number; size?: "sm" | "md" | "lg" | "display"; align?: "start" | "center"; required?: boolean;
  titleTestID?: string; style?: SurfaceStyle }) {
  const headingRoles = { sm: "section", md: "page", lg: "display", display: "welcome" } as const;
  const headingToken = () => `type.heading.${headingRoles[props.size ?? "md"]}`;
  const titleSize = () => {
    const base = sizeToken(`${headingToken()}.fontSize`);
    return useAppearance().scaleText?.(base) ?? base;
  };
  return <View style={[{ flexDirection: "row", alignItems: props.align === "center" ? "center" : "flex-start",
    gap: space(5), minWidth: 0 }, props.style]}>
    {props.leading}
    <View style={{ flex: 1, minWidth: 0, gap: space(props.size === "display" ? 3 : 2),
      alignItems: props.align === "center" ? "center" : "stretch" }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space(1) }}>
        <TextLabel heading={props.level ?? 1} testID={props.titleTestID} size={titleSize()}
          lineHeight={titleSize() * sizeToken(`${headingToken()}.lineHeight`)}
          weight={sizeToken(`${headingToken()}.fontWeight`)}
          style={{ minWidth: 0, flexShrink: 1 }}>{props.title}</TextLabel>
        <If when={props.required}><TextLabel tone="danger">*</TextLabel></If>
      </View>
      <If when={props.description}>{text => <TextLabel tone="secondary">{text()}</TextLabel>}</If>
    </View>
    {props.action}
  </View>;
}

export function AppearancePreviewCard(props: {
  image?: ImageProps["src"];
  title: string;
  description: string;
  compact?: boolean;
  action: JSX.Element;
}) {
  return <View style={{ flexDirection: props.compact ? "column" : "row",
    alignItems: props.compact ? "stretch" : "center", gap: space(4), minWidth: 0,
    paddingVertical: space(4), paddingHorizontal: space(5) }}>
    <If when={props.image}>
      {image => <Image src={image()} accessibilityElementsHidden
        style={{ width: 160, height: 100, borderRadius: sizeToken("radius.lg"), flexShrink: 0, objectFit: "cover" }} />}
    </If>
    <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
      <TextLabel weight="600">{props.title}</TextLabel>
      <TextLabel tone="secondary" size={sizeToken("type.label.sm.fontSize")}>{props.description}</TextLabel>
    </View>
    {props.action}
  </View>;
}

export function NumberBadge(props: { value: number | string; label?: string; style?: SurfaceStyle }) {
  return <View accessibilityLabel={props.label} style={[{ alignSelf: "center", flexShrink: 0, minWidth: 18,
    minHeight: 18, paddingHorizontal: 5, alignItems: "center", justifyContent: "center", borderRadius: sizeToken("radius.pill"),
    backgroundColor: token("color.surface.tertiary") }, props.style]}>
    <TextLabel size={11} lineHeight={14} weight="500" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>{props.value}</TextLabel>
  </View>;
}

/** Keep the original RGB channels at zero alpha so the Canvas fade avoids a dark fringe. */
function withZeroAlpha(color: string): string {
  const c = color.trim();
  if (c.startsWith("#")) {
    const hex = c.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return `rgba(${r}, ${g}, ${b}, 0)`;
    } else if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return `rgba(${r}, ${g}, ${b}, 0)`;
    }
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(c);
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, 0)`;
  return "transparent";
}

export function ScrollArea(props: Pick<ScrollProps, "onScroll" | "smoothWheel" | "wheelLineHeight" | "pagingEnabled" | "role"> & {
  children?: JSX.Element; orientation?: "horizontal" | "vertical";
  scrollbarVisibility?: "auto" | "hover" | "always" | "hidden"; label?: string; edgeFade?: boolean; edgeColor?: string;
  scrollRef?: (ref: ScrollRef | null) => void; contentStyle?: SurfaceStyle; style?: SurfaceStyle; testID?: string;
  onLayout?: ViewProps["onLayout"] }) {
  const hovered = signal(false);
  const horizontal = () => props.orientation === "horizontal";
  let viewportLen = 0;
  let contentLen = 0;
  let scrollDist = 0;
  let prevBefore = false;
  let prevAfter = false;
  const showBefore = signal(false);
  const showAfter = signal(false);
  const syncFade = () => {
    const nextBefore = scrollDist > 1;
    const nextAfter = viewportLen > 0 && Math.max(0, contentLen - viewportLen) - scrollDist > 1;
    if (nextBefore !== prevBefore) {
      prevBefore = nextBefore;
      showBefore.set(nextBefore);
    }
    if (nextAfter !== prevAfter) {
      prevAfter = nextAfter;
      showAfter.set(nextAfter);
    }
  };
  const fade = (start: boolean) => {
    const solid = () => props.edgeColor ?? token("color.surface.raised");
    const direction = () => horizontal()
      ? (start ? "to right" : "to left")
      : (start ? "to bottom" : "to top");
    return <View accessibilityElementsHidden
      style={[{
        position: "absolute", pointerEvents: "none",
        backgroundImage: `linear-gradient(${direction()}, ${solid()} 0%, ${withZeroAlpha(solid())} 100%)`,
      }, horizontal()
        ? { top: 0, bottom: 0, width: 24, left: start ? 0 : undefined, right: start ? undefined : 0 }
        : { left: 0, right: 0, height: 20, top: start ? 0 : undefined, bottom: start ? undefined : 0 }]} />;
  };
  const hoverScrollbar = () => props.scrollbarVisibility === "hover";
  return <View onLayout={props.onLayout} style={[{ minWidth: 0, minHeight: 0, position: "relative" }, props.style]}>
    <Scroll testID={props.testID} ref={node => { if (typeof props.scrollRef === "function") props.scrollRef(node); }}
      role={props.role} accessibilityLabel={props.label} horizontal={horizontal()}
      smoothWheel={props.smoothWheel ?? true} wheelLineHeight={props.wheelLineHeight ?? desktopWheelLineHeight()} pagingEnabled={props.pagingEnabled}
      scrollEventThrottle={props.onScroll ? 8 : props.edgeFade ? 32 : undefined}
      scrollbar={props.scrollbarVisibility !== "hidden" && (!hoverScrollbar() || hovered())}
      onMouseEnter={hoverScrollbar() ? (() => hovered.set(true)) : undefined}
      onMouseLeave={hoverScrollbar() ? (() => hovered.set(false)) : undefined}
      onLayout={props.edgeFade ? (event => {
        const size = event.bounds.size;
        viewportLen = horizontal() ? size.width : size.height;
        syncFade();
      }) : undefined}
      onScroll={props.onScroll || props.edgeFade ? (event => {
        props.onScroll?.(event);
        if (!props.edgeFade) return;
        const { offset, contentSize, size } = event;
        scrollDist = Math.abs(horizontal() ? offset.x : offset.y);
        viewportLen = horizontal() ? size.width : size.height;
        contentLen = horizontal() ? contentSize.width : contentSize.height;
        syncFade();
      }) : undefined} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 0 }} contentStyle={props.edgeFade ? undefined : props.contentStyle}>
      <If when={props.edgeFade} else={props.children}>
        <View
          onLayout={event => {
            const size = event.bounds.size;
            contentLen = horizontal() ? size.width : size.height;
            syncFade();
          }}
          style={[horizontal() ? { flexDirection: "row", alignItems: "center", flexShrink: 0 } : { flexDirection: "column", flexShrink: 0 }, props.contentStyle]}
        >
          {props.children}
        </View>
      </If>
    </Scroll>
    <If when={props.edgeFade && showBefore()}>{fade(true)}</If>
    <If when={props.edgeFade && showAfter()}>{fade(false)}</If>
  </View>;
}

export function RollingText(props: { text: string; transitionKey?: string | number; behavior?: "ellipsis" | "marquee";
  marqueeActive?: boolean; size?: number; style?: SurfaceStyle; textStyle?: StyleProp<TextStyle> }) {
  const offset = createAnimatedValue(0);
  const fade = createAnimatedValue(1);
  const marquee = createAnimatedValue(0);
  const previous = signal(props.text);
  const priorText = signal(props.text);
  let priorKey: string | number = props.transitionKey ?? props.text;
  const viewport = signal(0);
  const content = signal(0);
  const moving = () => props.behavior === "marquee" && Boolean(props.marqueeActive) && content() > viewport() && viewport() > 0 && !reduceMotion();
  effect(() => {
    const key = props.transitionKey ?? props.text;
    const text = props.text;
    if (key === priorKey) return;
    priorKey = key;
    previous.set(priorText());
    priorText.set(text);
    if (reduceMotion()) return;
    offset.set(16);
    fade.set(0);
    void offset.timing(0, { duration: 210, easing: "linear" });
    void fade.timing(1, { duration: 210, easing: "linear" });
  });
  effect(() => {
    if (moving()) {
      const distance = content() - viewport();
      void marquee.keyframes([0, 0, -distance, -distance, 0], {
        duration: Math.max(2000, distance * 25), iterations: "infinite", easing: "linear",
      });
      cleanup(() => { void marquee.stop(); marquee.set(0); });
    }
  });
  cleanup(() => { void offset.stop(); void fade.stop(); });
  return <View style={[{ minWidth: 0, overflow: "hidden" }, props.style]} onLayout={event => viewport.set(event.bounds.size.width)}>
    <View style={{ transform: [{ translateY: offset }], opacity: fade }}>
      <TextLabel size={props.size} style={[{ numberOfLines: 1, textOverflow: "ellipsis" }, props.textStyle]}>{props.text}</TextLabel>
    </View>
    <View accessibilityElementsHidden style={{ position: "absolute", pointerEvents: "none", top: 0, left: 0, right: 0,
      transform: [{ translateY: offset.sub(16) }], opacity: fade.mul(-1).add(1) }}>
      <TextLabel size={props.size} style={[{ numberOfLines: 1, textOverflow: "ellipsis" }, props.textStyle]}>{previous()}</TextLabel>
    </View>
    <If when={props.behavior === "marquee" && props.marqueeActive && !reduceMotion()}>
      <View accessibilityElementsHidden onLayout={event => content.set(event.bounds.size.width)}
        style={{ position: "absolute", pointerEvents: "none", top: 0, left: 0, width: "max-content", opacity: moving() ? 1 : 0,
          backgroundColor: token("color.surface.raised"), transform: [{ translateX: marquee }] }}>
        <TextLabel size={props.size} style={[{ numberOfLines: 1 }, props.textStyle]}>{props.text}</TextLabel>
      </View>
    </If>
  </View>;
}

export function OverflowText(props: { children: string; title?: string; lines?: number; behavior?: "fade" | "marquee";
  overflowStyle?: "fade" | "ellipsis" | "ellipsis-middle"; marqueeActive?: boolean; size?: number;
  style?: SurfaceStyle; textStyle?: StyleProp<TextStyle>; testID?: string }) {
  const hovered = signal(false);
  const available = signal(0);
  const natural = signal(0);
  const fade = () => (props.lines ?? 1) === 1 && props.overflowStyle === "fade";
  const overflows = () => available() > 0 && natural() > available() + 1;
  const marquee = () => (props.behavior ?? "marquee") === "marquee" && (props.lines ?? 1) === 1;
  return <View testID={props.testID} tooltip={(props.title ?? (hovered() && overflows() ? props.children : "")) || undefined}
    onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}
    onLayout={event => available.set(event.bounds.size.width)}
    style={[{ minWidth: 0, flexShrink: 1, overflow: "hidden",
      maskImage: fade() && overflows() && !(marquee() && (hovered() || props.marqueeActive))
        ? "linear-gradient(to right, currentColor 0, currentColor calc(100% - 16px), transparent 100%)" : undefined }, props.style]}>
    <If when={fade() || hovered() && props.title === undefined}>
      <View accessibilityElementsHidden onLayout={event => natural.set(event.bounds.size.width)}
        style={{ position: "absolute", width: "max-content", opacity: 0, pointerEvents: "none" }}>
        <TextLabel size={props.size} style={[props.textStyle, { numberOfLines: 1 }]}>{props.children}</TextLabel>
      </View>
    </If>
    <If when={marquee()} else={<TextLabel size={props.size} style={[{ numberOfLines: props.lines ?? 1,
      textOverflow: props.overflowStyle === "fade" ? "clip" : props.overflowStyle ?? "ellipsis" }, props.textStyle]}>
      {props.children}
    </TextLabel>}>
      <RollingText text={props.children} size={props.size} behavior="marquee"
        textStyle={props.textStyle} marqueeActive={hovered() || props.marqueeActive} />
    </If>
  </View>;
}

export function ShimmerText(props: { text: string; active?: boolean; size?: number; style?: SurfaceStyle }) {
  const phase = createAnimatedValue(0);
  const width = signal(0);
  const active = () => props.active !== false && lifecycle() !== "background" && !reduceMotion();
  effect(() => {
    if (!active()) return;
    phase.set(0);
    void phase.keyframes([0, 1], { duration: 1600, iterations: "infinite", easing: "linear" });
    cleanup(() => { void phase.stop(); });
  });
  return <View style={[{ alignSelf: "flex-start", minWidth: 0, overflow: "hidden" }, props.style]}
    onLayout={event => width.set(event.bounds.size.width)}>
    <TextLabel size={props.size} tone="muted">{props.text}</TextLabel>
    <If when={active()}>
      <View accessibilityElementsHidden style={{ position: "absolute", pointerEvents: "none", width: 44, top: 0, bottom: 0,
        overflow: "hidden", transform: [{ translateX: phase.mul(width() + 44).sub(44) }] }}>
        <TextLabel size={props.size} style={{ width: width(), transform: [{ translateX: phase.mul(-(width() + 44)).add(44) }] }}>
          {props.text}
        </TextLabel>
      </View>
    </If>
  </View>;
}
