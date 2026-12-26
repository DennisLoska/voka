const SVG_NS = "http://www.w3.org/2000/svg";

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "text",
  "tspan",
  "defs",
  "marker",
  "clippath",
  "lineargradient",
  "radialgradient",
  "stop",
]);

const ALLOWED_SVG_ATTRS = new Set([
  "xmlns",
  "viewbox",
  "preserveaspectratio",
  "id",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "width",
  "height",
  "d",
  "points",
  "dx",
  "dy",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "transform",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "dominant-baseline",
  "letter-spacing",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "markerwidth",
  "markerheight",
  "refx",
  "refy",
  "orient",
  "marker-start",
  "marker-mid",
  "marker-end",
  "clip-path",
  "clip-rule",
]);

const URL_REF_ATTRS = new Set([
  "fill",
  "stroke",
  "clip-path",
  "marker-start",
  "marker-mid",
  "marker-end",
]);

const SAFE_INTERNAL_URL = /^url\(\s*#[A-Za-z_][A-Za-z0-9_-]*\s*\)$/;
const DANGEROUS_VALUE_PATTERN = /(javascript:|vbscript:|data:|expression\s*\(|@import|\\)/i;

function isSafeSvgAttr(name: string, value: string, isRootSvg: boolean): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith("on")) return false;
  if (!ALLOWED_SVG_ATTRS.has(lower)) return false;
  if (isRootSvg && (lower === "width" || lower === "height")) return false;

  const trimmed = value.trim();
  if (DANGEROUS_VALUE_PATTERN.test(trimmed)) return false;

  if (/url\s*\(/i.test(trimmed)) {
    return URL_REF_ATTRS.has(lower) && SAFE_INTERNAL_URL.test(trimmed);
  }

  return true;
}

function sanitizeSvgWithDom(raw: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(raw, "image/svg+xml");
  const root = doc.documentElement;
  if (!root) {
    return "";
  }
  if (
    root.localName.toLowerCase() !== "svg" ||
    root.namespaceURI !== SVG_NS ||
    doc.querySelector("parsererror")
  ) {
    return "";
  }

  // Capture numeric width/height before stripping root dimensions so viewBox can be synthesized if missing.
  const hasViewBox = root.hasAttribute("viewBox");
  const rawW = root.getAttribute("width");
  const rawH = root.getAttribute("height");

  const walk = (node: Element, isRoot: boolean) => {
    // Walk all childNodes (not just .children) so CDATA, comments, and processing instructions are removed.
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 1) {
        const el = child as Element;
        const tag = el.localName.toLowerCase();
        if (el.namespaceURI !== SVG_NS || !ALLOWED_SVG_TAGS.has(tag)) {
          el.remove();
          continue;
        }
        walk(el, false);
      } else if (child.nodeType !== 3) {
        // Keep plain text nodes (nodeType === 3, e.g. <text>); remove comments/CDATA/PIs.
        child.remove();
      }
    }

    for (const attr of Array.from(node.attributes)) {
      if (!isSafeSvgAttr(attr.name, attr.value, isRoot)) {
        node.removeAttribute(attr.name);
      }
    }
  };

  walk(root, true);

  if (!hasViewBox && rawW && rawH) {
    const wn = Number.parseFloat(rawW);
    const hn = Number.parseFloat(rawH);
    if (Number.isFinite(wn) && Number.isFinite(hn) && wn > 0 && hn > 0) {
      root.setAttribute("viewBox", `0 0 ${wn} ${hn}`);
    }
  }
  root.setAttribute("preserveAspectRatio", "xMidYMid meet");

  return new XMLSerializer().serializeToString(root);
}

const TOKEN_ATTR_RE =
  /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+))/g;

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Allowlist-based fallback SVG sanitizer for non-DOM environments (such as Bun unit tests).
 * Rejects comments, CDATA, processing instructions, disallowed tags (including script/title/desc/foreignObject),
 * and non-allowlisted or dangerous attributes regardless of separator syntax (e.g. `<rect/onload=...>`).
 */
export function sanitizeSvgFallback(raw: string): string {
  const trimmed = raw.trim();
  if (!/^<svg[\s/>]/i.test(trimmed) || !/<\/svg\s*>\s*$/i.test(trimmed)) {
    return "";
  }

  // Strip comments, CDATA sections, and processing instructions upfront.
  const withoutSpecials = trimmed
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "");

  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:_-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  const output: string[] = [];
  let lastIndex = 0;
  let skippedDepth = 0;
  let rootSeen = false;
  let openDepth = 0;

  for (const match of withoutSpecials.matchAll(tokenRe)) {
    const full = match[0];
    const index = match.index ?? 0;
    const isClosing = match[1] === "/";
    const rawTag = match[2];
    const rawAttrs = match[3] ?? "";
    const isSelfClosing = match[4] === "/";
    const tagLower = rawTag.toLowerCase();

    if (skippedDepth === 0 && index > lastIndex) {
      output.push(withoutSpecials.slice(lastIndex, index));
    }
    lastIndex = index + full.length;

    const allowed = ALLOWED_SVG_TAGS.has(tagLower);

    if (isClosing) {
      if (skippedDepth > 0) {
        skippedDepth -= 1;
      } else if (allowed && openDepth > 0) {
        openDepth -= 1;
        output.push(`</${rawTag}>`);
      }
      continue;
    }

    if (skippedDepth > 0) {
      if (!isSelfClosing) skippedDepth += 1;
      continue;
    }

    if (!allowed) {
      if (!isSelfClosing) skippedDepth = 1;
      continue;
    }

    const isRoot = !rootSeen && tagLower === "svg";
    if (isRoot) rootSeen = true;

    const cleanAttrs: string[] = [];
    // Replace `/` separators before attribute parsing so `<rect/onload=...>` cannot hide attrs.
    const normalizedAttrChunk = rawAttrs.replace(/(^|[\s/])(?=[a-zA-Z_:])/g, " ");
    for (const attrMatch of normalizedAttrChunk.matchAll(TOKEN_ATTR_RE)) {
      const attrName = attrMatch[1];
      const attrValue = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
      if (isSafeSvgAttr(attrName, attrValue, isRoot)) {
        cleanAttrs.push(`${attrName}="${escapeXmlAttr(attrValue)}"`);
      }
    }

    const attrStr = cleanAttrs.length > 0 ? ` ${cleanAttrs.join(" ")}` : "";
    output.push(`<${rawTag}${attrStr}${isSelfClosing ? "/>" : ">"}`);
    if (!isSelfClosing) {
      openDepth += 1;
    }
  }

  if (skippedDepth === 0 && lastIndex < withoutSpecials.length) {
    output.push(withoutSpecials.slice(lastIndex));
  }

  const result = output.join("").trim();
  if (!rootSeen || !/^<svg[\s>]/i.test(result) || !/<\/svg>$/i.test(result)) {
    return "";
  }
  return result;
}

/**
 * Sanitizes an inline SVG diagram string so it can be safely rendered into the DOM.
 */
export function sanitizeSvg(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (typeof DOMParser !== "undefined" && typeof XMLSerializer !== "undefined") {
    return sanitizeSvgWithDom(trimmed);
  }
  return sanitizeSvgFallback(trimmed);
}

/**
 * Validates an image diagram URL so only safe http(s) or same-origin relative paths are rendered.
 */
export function safeImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\\")) return null;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return null;
    try {
      const dummyOrigin = "https://voka.local";
      const parsed = new URL(trimmed, dummyOrigin);
      if (parsed.origin !== dummyOrigin) return null;
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}
