import type { ViewStyle } from "nsh";
import { token, useAppearance } from "./appearance";
import type { ButtonVariant, IconButtonVariant } from "./controls";
import { MOTION_DURATION } from "./motion";

export function controlPaintTransition(): ViewStyle {
  return {
    transitionProperty: "background-color, border-color, color",
    transitionDuration: MOTION_DURATION.fast,
    transitionTimingFunction: "linear",
  };
}

type InteractionPaint = { background: string; border: string };
type ActionPaint = {
  resting: InteractionPaint;
  hover: InteractionPaint;
  pressed: InteractionPaint;
  content: string;
  hoverContent?: string;
  blur?: string;
};

function componentPaint(key: string, fallback: string): string {
  const value = useAppearance().tokens[key];
  return typeof value === "string" ? value : token(fallback);
}

function surface(background: string, border = "transparent"): InteractionPaint {
  return { background, border };
}

function glassPaint(): ActionPaint {
  const background = componentPaint("component.glassAction.background", "color.surface.raised");
  const border = componentPaint("component.glassAction.border", "color.border.subtle");
  return {
    resting: surface(background, border),
    hover: surface(componentPaint("component.glassAction.hover", "color.action.neutral.surfaceHover"), border),
    pressed: surface(componentPaint("component.glassAction.pressed", "color.action.neutral.surfacePressed"), border),
    content: token("color.content.primary"),
    blur: componentPaint("effect.blur.subtle", "effect.blur.base"),
  };
}

export function textButtonPaint(variant: ButtonVariant, danger: boolean, disabled: boolean, selected: boolean): ActionPaint {
  const fill = componentPaint("component.button.fillBackground", "color.surface.subtle");
  const border = componentPaint("component.button.outlineBorder", "color.border.default");
  const interactiveBorder = componentPaint("component.button.outlineBorderInteractive", "color.border.strong");
  const neutralDisabled = token("color.action.neutral.contentDisabled");
  const outline: ActionPaint = {
    resting: surface("transparent", border),
    hover: surface(fill, interactiveBorder), pressed: surface(fill, interactiveBorder),
    content: componentPaint("component.button.content", "color.content.primary"),
  };
  let paint = outline;
  switch (variant) {
    case "primary":
      paint = {
        resting: surface(disabled ? fill : componentPaint("component.button.primaryBackground", "color.action.primary.background")),
        hover: surface(componentPaint("component.button.primaryBackgroundHover", "color.action.primary.hover")),
        pressed: surface(componentPaint("component.button.primaryBackgroundPressed", "color.action.primary.pressed")),
        content: token("color.action.primary.content"),
      };
      break;
    case "accent": {
      const accent = token("color.accent.default");
      paint = { resting: surface(disabled ? fill : accent), hover: surface(token("color.accent.hover")),
        pressed: surface(accent), content: token("color.content.inverse") };
      break;
    }
    case "fill":
      paint = {
        resting: surface(fill),
        hover: surface(componentPaint("component.button.fillBackgroundHover", "color.action.neutral.surfaceHover")),
        pressed: surface(componentPaint("component.button.fillBackgroundPressed", "color.action.neutral.surfacePressed")),
        content: outline.content,
      };
      break;
    case "secondary": {
      const background = token("color.surface.tertiary");
      paint = { resting: surface(background), hover: surface(background, token("color.border.default")),
        pressed: surface(background, token("color.border.strong")), content: token("color.action.neutral.content") };
      break;
    }
    case "field-save": {
      if (disabled) {
        const idle = surface(fill, token("color.border.subtle"));
        return { resting: idle, hover: idle, pressed: idle, content: token("color.content.muted") };
      }
      return {
        resting: surface(componentPaint("component.button.primaryBackground", "color.action.primary.background")),
        hover: surface(componentPaint("component.button.primaryBackgroundHover", "color.action.primary.hover")),
        pressed: surface(componentPaint("component.button.primaryBackgroundHover", "color.action.primary.hover")),
        content: token("color.action.primary.content"),
      };
    }
    case "quiet":
    case "ghost":
      paint = { resting: surface("transparent"), hover: surface(token("color.action.quiet.hover")),
        pressed: surface(token("color.action.neutral.surfacePressed")), content: token("color.content.secondary") };
      break;
    case "text":
      paint = {
        resting: surface("transparent"), hover: surface("transparent"), pressed: surface("transparent"),
        content: componentPaint("component.button.textContent", "color.accent.default"),
        hoverContent: componentPaint("component.button.textContentHover", "color.accent.hover"),
      };
      break;
    case "soft":
      paint = { ...outline, resting: surface(token("color.surface.subtle"), border) };
      break;
    case "glass":
      paint = glassPaint();
      break;
  }
  if (danger) {
    const solid = variant === "primary" || variant === "accent";
    const dangerInk = token("color.status.danger.content");
    const dangerFill = solid ? dangerInk : token("color.status.danger.surface");
    const dangerBorder = solid ? "transparent" : token("color.status.danger.border");
    const tinted = solid || variant === "fill" || variant === "secondary";
    paint = {
      resting: surface(tinted ? solid && disabled ? fill : dangerFill : paint.resting.background, dangerBorder),
      hover: surface(dangerFill, dangerBorder), pressed: surface(dangerFill, dangerBorder),
      content: solid ? token("color.content.inverse") : dangerInk,
    };
  }
  if (disabled) {
    paint = { ...paint, hoverContent: undefined, content: variant === "text" && !danger
      ? componentPaint("component.button.textContentDisabled", "color.accent.disabled")
      : variant === "primary" && !danger
        ? componentPaint("component.button.primaryContentDisabled", "color.action.neutral.contentDisabled") : neutralDisabled };
  }
  if (selected) paint = { ...paint, resting: { ...paint.resting, background: token("color.selection.surface") } };
  return paint;
}

export function iconButtonPaint(variant: IconButtonVariant | undefined, danger: boolean, disabled: boolean, selected: boolean): ActionPaint {
  const hover = token("color.action.neutral.surfaceHover");
  const resting = selected ? token("color.selection.surface") : "transparent";
  let paint: ActionPaint = {
    resting: surface(resting),
    hover: surface(hover), pressed: surface(hover),
    content: token(variant === "annotation" ? "color.content.muted"
      : selected || variant ? "color.content.primary" : "color.content.secondary"),
    hoverContent: variant === "annotation" ? token("color.content.secondary") : undefined,
  };
  switch (variant) {
    case "fill":
      paint = { ...paint, resting: surface(token("color.action.neutral.surface")),
        pressed: surface(token("color.action.neutral.surfacePressed")) };
      break;
    case "glass":
      paint = glassPaint();
      break;
    case "outline":
      paint = { ...paint, resting: surface(resting, hover) };
      break;
    case "primary":
      paint = { resting: surface(token(disabled ? "color.action.neutral.surface" : "color.action.primary.background")),
        hover: surface(token("color.action.primary.hover")), pressed: surface(token("color.action.primary.pressed")),
        content: token("color.action.primary.content") };
      break;
  }
  if (danger) {
    const solid = variant === "primary" && !disabled;
    const background = token(solid ? "color.status.danger.content" : "color.status.danger.surface");
    paint = { ...paint, resting: solid || variant === "fill" || selected ? surface(background) : paint.resting,
      hover: surface(background), pressed: surface(background), hoverContent: undefined,
      content: token(solid ? "color.content.inverse" : "color.status.danger.emphasis") };
  }
  return disabled ? { ...paint, content: token("color.action.neutral.contentDisabled"), hoverContent: undefined } : paint;
}
