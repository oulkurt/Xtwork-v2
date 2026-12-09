import { createElement, forwardRef, useEffect, useId, useMemo, useRef } from "react";
import { animate, badgeStyle, bindTrigger, lineIconMarkup, triggerHost, VARIANTS } from "kubai-icons/runtime";

const DEFAULT_VIEWBOX = "0 0 24 24";
const DEFAULT_LINE_VARIANT = "solid-tint";
const DEFAULT_LAYERED_VARIANT = "color";
const DEFAULT_STROKE_WIDTH = 1.75;
const DEFAULT_TRIGGER = "auto";

function escapeHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

function resolveStrokeWidth(strokeWidth, size, absoluteStrokeWidth) {
  const numericStroke = strokeWidth === undefined ? DEFAULT_STROKE_WIDTH : Number(strokeWidth);
  const safeStroke = Number.isFinite(numericStroke) && numericStroke > 0 ? numericStroke : DEFAULT_STROKE_WIDTH;
  if (!absoluteStrokeWidth) return safeStroke;
  const numericSize = typeof size === "number" ? size : Number.parseFloat(String(size));
  const safeSize = Number.isFinite(numericSize) && numericSize > 0 ? numericSize : 24;
  return (safeStroke * 24) / safeSize;
}

export const KubaiIcon = forwardRef(function KubaiIcon(
  {
    icon,
    size = 24,
    color,
    fill,
    variant,
    badgeColor,
    strokeWidth,
    absoluteStrokeWidth = false,
    trigger = DEFAULT_TRIGGER,
    hover,
    active,
    defaultActive,
    onActiveChange,
    title,
    className,
    style,
    ...rest
  },
  ref,
) {
  const rawId = useId();
  const id = "k" + rawId.replace(/[^a-zA-Z0-9_-]/g, "");
  const isLine = icon.style === "line";
  const resolvedVariant = variant ?? (isLine ? DEFAULT_LINE_VARIANT : DEFAULT_LAYERED_VARIANT);
  const resolvedStroke = resolveStrokeWidth(strokeWidth, size, absoluteStrokeWidth);
  const markup = isLine ? lineIconMarkup(icon, { strokeWidth: resolvedStroke, variant: resolvedVariant }) : icon.markup;
  const inner = useMemo(
    () => ({ __html: (title ? `<title>${escapeHtml(title)}</title>` : "") + markup.replace(/__K__/g, id) }),
    [markup, id, title],
  );
  const svgRef = useRef(null);
  const ctlRef = useRef(null);
  const toggleRef = useRef(onActiveChange);
  toggleRef.current = onActiveChange;
  const controlled = active !== undefined;
  const isDuoOrLine = icon.style === "duotone" || isLine;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return undefined;
    const start = controlled ? active : defaultActive;
    const ctl = animate(svg, icon, { state: start ? { active: true } : {}, variant: resolvedVariant });
    ctlRef.current = ctl;
    if (hover !== undefined) ctl.hover(hover, true);
    let unbind;
    const host = triggerHost(svg, icon, trigger);
    if (host) {
      unbind = bindTrigger(host, ctl, icon, (next) => {
        if (!controlled) ctl.state({ active: next });
        toggleRef.current?.(next);
      });
    }
    return () => {
      unbind?.();
      ctl.destroy();
      ctlRef.current = null;
    };
  }, [inner, trigger]);

  useEffect(() => {
    if (hover !== undefined) ctlRef.current?.hover(hover);
  }, [hover]);

  useEffect(() => {
    if (controlled) ctlRef.current?.state({ active });
  }, [active, controlled]);

  const setRef = (element) => {
    svgRef.current = element;
    if (typeof ref === "function") ref(element);
    else if (ref) ref.current = element;
  };

  const explicitFillStyle = fill && fill !== "none" ? { "--kl-fill": fill } : null;
  const mergedStyle = {
    ...(isDuoOrLine ? null : VARIANTS[resolvedVariant]),
    ...(color ? { color } : null),
    ...badgeStyle(icon, badgeColor),
    ...explicitFillStyle,
    ...style,
  };

  return createElement("svg", {
    ref: setRef,
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: icon.viewBox || (isLine ? DEFAULT_VIEWBOX : "0 -3 31 31"),
    width: size,
    height: size,
    fill: "none",
    overflow: "visible",
    role: title ? "img" : undefined,
    "aria-hidden": title ? undefined : true,
    className: [
      "kubai-icon",
      icon.style === "duotone" && "kubai-duotone",
      isLine && "kubai-line",
      `kubai-icon-${icon.name}`,
      className,
    ]
      .filter(Boolean)
      .join(" "),
    style: mergedStyle,
    dangerouslySetInnerHTML: inner,
    ...rest,
  });
});

export function createCompatIcon(icon) {
  const Component = forwardRef(function CompatKubaiIcon(props, ref) {
    return createElement(KubaiIcon, { ...props, icon, ref });
  });
  Component.displayName = icon.name;
  Component.icon = icon;
  return Component;
}

export function createLucideIcon(iconName, iconNode) {
  const Component = forwardRef(function CustomCompatIcon(
    {
      color = "currentColor",
      size = 24,
      strokeWidth,
      absoluteStrokeWidth = false,
      className,
      children,
      title,
      ...rest
    },
    ref,
  ) {
    const resolvedStroke = resolveStrokeWidth(strokeWidth, size, absoluteStrokeWidth);
    const nodes = iconNode.map(([tag, attrs], index) =>
      createElement(tag, { ...attrs, key: attrs.key ?? `${iconName}-${index}` }),
    );
    return createElement(
      "svg",
      {
        ref,
        xmlns: "http://www.w3.org/2000/svg",
        width: size,
        height: size,
        viewBox: DEFAULT_VIEWBOX,
        fill: "none",
        stroke: color,
        strokeWidth: resolvedStroke,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        overflow: "visible",
        role: title ? "img" : undefined,
        "aria-hidden": title ? undefined : true,
        className: ["kubai-icon", "kubai-line", `kubai-icon-${iconName}`, className].filter(Boolean).join(" "),
        ...rest,
      },
      title ? createElement("title", { key: "title" }, title) : null,
      ...nodes,
      children,
    );
  });
  Component.displayName = iconName;
  return Component;
}
