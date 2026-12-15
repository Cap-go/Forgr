import {
  createTemplateActivityRecord,
  resolveTemplateSurface,
  type JsonObject,
  type ResolvedSvgTemplateLayout,
  type SvgTemplateActionDefinition,
  type SvgTemplateDefinition,
  type SvgTemplateFrame,
  type SvgTemplateHotspot,
  type SvgTemplateLayout,
  type SvgTemplateState,
  type SvgTemplateTimerDefinition,
} from '@capgo/capacitor-widget-kit';
import type { WidgetSize } from './layout';

export const MAX_WIDGET_HOTSPOTS = 8;

export const WIDGET_DIMENSIONS: Record<WidgetSize, { width: number; height: number }> = {
  small: { width: 170, height: 170 },
  medium: { width: 360, height: 170 },
  large: { width: 360, height: 380 },
};

export interface WidgetValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  resolvedSvg: string;
}

export interface WidgetDefinitionInput {
  id?: string;
  version?: string;
  size?: WidgetSize;
  width?: number;
  height?: number;
  svg?: string;
  frames?: SvgTemplateFrame[];
  frameIdPath?: string;
  defaultFrameId?: string;
  hotspots?: SvgTemplateHotspot[];
  actions?: SvgTemplateActionDefinition[];
  timers?: SvgTemplateTimerDefinition[];
  metadata?: JsonObject;
  definition?: SvgTemplateDefinition;
}

export function normalizeWidgetSize(value: unknown, fallback: WidgetSize = 'medium'): WidgetSize {
  if (value === 'small' || value === 'medium' || value === 'large') return value;
  return fallback;
}

export function normalizeHexColor(value: unknown, fallback = '#1c1c1e'): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed.toLowerCase();
  return fallback;
}

export function sanitizeSvgMarkup(svg: string): string {
  return String(svg ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/>/gi, '')
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<foreignObject\b[^>]*\/>/gi, '')
    .replace(/<image\b[^>]*(?:xlink:)?href\s*=\s*(?:"https?:\/\/[^"]*"|'https?:\/\/[^']*')[^>]*>(?:[\s\S]*?<\/image>)?/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/((?:xlink:)?href\s*=\s*["'])\s*javascript:[^"']*(["'])/gi, '$1#$2')
    .trim();
}

interface ParsedSvgRootTag {
  attrs: Map<string, string>;
  insertIndex: number;
}

function isSvgWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/** Parses the root `<svg ...>` tag attributes using a quote-aware scanner. */
function parseSvgRootTag(svg: string): ParsedSvgRootTag | null {
  let pos = 0;
  let tagStart = -1;
  while (pos < svg.length) {
    if (svg.startsWith('<!--', pos)) {
      const commentEnd = svg.indexOf('-->', pos + 4);
      if (commentEnd < 0) return null;
      pos = commentEnd + 3;
      continue;
    }
    if (svg.startsWith('<?', pos)) {
      const piEnd = svg.indexOf('?>', pos + 2);
      if (piEnd < 0) return null;
      pos = piEnd + 2;
      continue;
    }
    if (svg[pos] === '<' && svg.slice(pos, pos + 4).toLowerCase() === '<svg') {
      const next = svg[pos + 4] ?? '';
      if (!next || isSvgWhitespace(next) || next === '>' || next === '/') {
        tagStart = pos + 4;
        break;
      }
    }
    pos += 1;
  }
  if (tagStart < 0) return null;

  const attrs = new Map<string, string>();
  let idx = tagStart;
  while (idx < svg.length) {
    while (idx < svg.length && isSvgWhitespace(svg[idx])) idx += 1;
    if (idx >= svg.length) return null;

    const ch = svg[idx];
    if (ch === '>') {
      return { attrs, insertIndex: idx };
    }
    if (ch === '/') {
      if (svg[idx + 1] === '>') {
        return { attrs, insertIndex: idx };
      }
      idx += 1;
      continue;
    }

    const nameStart = idx;
    while (
      idx < svg.length
      && !isSvgWhitespace(svg[idx])
      && svg[idx] !== '='
      && svg[idx] !== '>'
      && svg[idx] !== '/'
      && svg[idx] !== '"'
      && svg[idx] !== '\''
    ) {
      idx += 1;
    }
    if (idx === nameStart) {
      idx += 1;
      continue;
    }
    const name = svg.slice(nameStart, idx).toLowerCase();

    while (idx < svg.length && isSvgWhitespace(svg[idx])) idx += 1;
    let value = '';
    if (svg[idx] === '=') {
      idx += 1;
      while (idx < svg.length && isSvgWhitespace(svg[idx])) idx += 1;
      const quote = svg[idx];
      if (quote === '"' || quote === '\'') {
        idx += 1;
        const valStart = idx;
        while (idx < svg.length && svg[idx] !== quote) idx += 1;
        if (idx >= svg.length) return null;
        value = svg.slice(valStart, idx);
        idx += 1;
      } else {
        const valStart = idx;
        while (
          idx < svg.length
          && !isSvgWhitespace(svg[idx])
          && svg[idx] !== '>'
          && !(svg[idx] === '/' && svg[idx + 1] === '>')
        ) {
          idx += 1;
        }
        value = svg.slice(valStart, idx);
      }
    }

    if (!attrs.has(name)) {
      attrs.set(name, value);
    }
  }
  return null;
}

export function ensureSvgRoot(svg: string, width: number, height: number): string {
  const trimmed = String(svg ?? '').trim();
  if (!trimmed) return '';
  const root = parseSvgRootTag(trimmed);
  if (!root) return trimmed;
  let additions = '';
  if (!root.attrs.has('xmlns')) {
    additions += ' xmlns="http://www.w3.org/2000/svg"';
  }
  if (!root.attrs.has('viewbox')) {
    additions += ` viewBox="0 0 ${width} ${height}"`;
  }
  if (!additions) return trimmed;
  return `${trimmed.slice(0, root.insertIndex)}${additions}${trimmed.slice(root.insertIndex)}`;
}

export function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sanitizeSvgMarkup(svg))}`;
}

export interface SvgViewBox {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

const XML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
};

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);/g, (full, entity: string) => {
    if (entity in XML_NAMED_ENTITIES) return XML_NAMED_ENTITIES[entity];
    const cp = entity.startsWith('#x')
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
      return full;
    }
    return String.fromCodePoint(cp);
  });
}

/** Parses `<svg viewBox="minX minY w h">` if present and valid, falling back to `0 0 fallbackWidth fallbackHeight`. */
export function parseSvgViewBox(svg: string, fallbackWidth: number, fallbackHeight: number): SvgViewBox {
  const safeW = Math.max(fallbackWidth, 1);
  const safeH = Math.max(fallbackHeight, 1);
  const fallback: SvgViewBox = { minX: 0, minY: 0, width: safeW, height: safeH };
  const root = parseSvgRootTag(String(svg ?? ''));
  const rawAttr = root?.attrs.get('viewbox');
  const raw = rawAttr ? decodeXmlEntities(rawAttr).trim() : '';
  if (!raw) return fallback;
  const tokens = raw.split(/[\s,]+/);
  if (tokens.length !== 4 || tokens.some((t) => !t)) return fallback;
  const parts = tokens.map(Number);
  if (!parts.every(Number.isFinite) || parts[2] <= 0 || parts[3] <= 0) {
    return fallback;
  }
  return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
}

/** Computes a change-detection key covering viewBox and resolved hotspot geometry, actions, and payloads. */
export function widgetHotspotSignature(resolved: ResolvedSvgTemplateLayout | null): string {
  const vb = parseSvgViewBox(resolved?.svg ?? '', resolved?.width ?? 170, resolved?.height ?? 170);
  return JSON.stringify({
    vb,
    hotspots: (resolved?.hotspots ?? []).map((item) => [
      item.id,
      item.actionId,
      item.role ?? '',
      item.label ?? '',
      item.payload ?? null,
      item.x,
      item.y,
      item.width,
      item.height,
    ]),
  });
}

function positiveNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return fallback;
}

function normalizeHotspots(hotspots: unknown): SvgTemplateHotspot[] | undefined {
  if (!Array.isArray(hotspots)) return undefined;
  const list: SvgTemplateHotspot[] = [];
  for (let i = 0; i < hotspots.length; i += 1) {
    const item = hotspots[i];
    if (!item || typeof item !== 'object') continue;
    const h = item as Partial<SvgTemplateHotspot>;
    const actionId = typeof h.actionId === 'string' ? h.actionId.trim() : '';
    const id = typeof h.id === 'string' && h.id.trim() ? h.id.trim() : `hotspot-${i + 1}`;
    if (!actionId && h.role !== 'link') continue;
    list.push({
      id,
      actionId: actionId || 'open',
      x: typeof h.x === 'number' && Number.isFinite(h.x) ? h.x : 0,
      y: typeof h.y === 'number' && Number.isFinite(h.y) ? h.y : 0,
      width: typeof h.width === 'number' && Number.isFinite(h.width) ? h.width : 0,
      height: typeof h.height === 'number' && Number.isFinite(h.height) ? h.height : 0,
      ...(typeof h.label === 'string' && h.label.trim() ? { label: h.label.trim() } : {}),
      ...(h.role === 'button' || h.role === 'link' ? { role: h.role } : {}),
      ...(h.payload && typeof h.payload === 'object' && !Array.isArray(h.payload) ? { payload: h.payload } : {}),
    });
  }
  return list;
}

function normalizeFrames(frames: unknown, width: number, height: number): SvgTemplateFrame[] | undefined {
  if (!Array.isArray(frames)) return undefined;
  const list: SvgTemplateFrame[] = [];
  for (const item of frames) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Partial<SvgTemplateFrame>;
    const id = typeof f.id === 'string' ? f.id.trim() : '';
    const rawSvg = typeof f.svg === 'string' ? ensureSvgRoot(sanitizeSvgMarkup(f.svg), width, height) : '';
    if (!id || !rawSvg) continue;
    const hotspots = normalizeHotspots(f.hotspots);
    list.push({
      id,
      svg: rawSvg,
      ...(hotspots ? { hotspots } : {}),
    });
  }
  return list.length ? list : undefined;
}

/** Checks raw SVG markup for disallowed constructs before sanitization strips them. */
export function findRawSvgSecurityErrors(definitionOrLayout: {
  svg?: unknown;
  frames?: unknown;
  definition?: SvgTemplateDefinition;
}): string[] {
  const errors: string[] = [];
  const home = definitionOrLayout.definition?.layouts?.homeScreen;
  const rawSvgs: string[] = [];
  if (typeof definitionOrLayout.svg === 'string') rawSvgs.push(definitionOrLayout.svg);
  if (Array.isArray(definitionOrLayout.frames)) {
    for (const f of definitionOrLayout.frames) {
      if (f && typeof f === 'object' && typeof (f as { svg?: unknown }).svg === 'string') {
        rawSvgs.push((f as { svg: string }).svg);
      }
    }
  }
  if (home) {
    if (typeof home.svg === 'string') rawSvgs.push(home.svg);
    if (Array.isArray(home.frames)) {
      for (const f of home.frames) {
        if (typeof f.svg === 'string') rawSvgs.push(f.svg);
      }
    }
  }
  for (const markup of rawSvgs) {
    if (/<script\b/i.test(markup)) errors.push('Widget SVG cannot contain <script> elements.');
    if (/<foreignObject\b/i.test(markup)) errors.push('Widget SVG cannot contain <foreignObject> elements.');
    if (/\son[a-z]+\s*=/i.test(markup)) errors.push('Widget SVG cannot contain inline event handlers.');
    if (/javascript:/i.test(markup)) errors.push('Widget SVG cannot contain javascript: URIs.');
  }
  return [...new Set(errors)];
}

export function normalizeWidgetInput(input: WidgetDefinitionInput): SvgTemplateDefinition {
  const size = normalizeWidgetSize(input.size);
  const dims = WIDGET_DIMENSIONS[size];
  const baseDef = input.definition;
  const home = baseDef?.layouts?.homeScreen;

  const width = positiveNumber(input.width ?? home?.width, dims.width);
  const height = positiveNumber(input.height ?? home?.height, dims.height);

  const rawSvg = input.svg ?? home?.svg;
  const svg = typeof rawSvg === 'string' && rawSvg.trim()
    ? ensureSvgRoot(sanitizeSvgMarkup(rawSvg), width, height)
    : undefined;
  const frames = normalizeFrames(input.frames ?? home?.frames, width, height);
  const hotspots = normalizeHotspots(input.hotspots ?? home?.hotspots);

  const homeScreen: SvgTemplateLayout = frames?.length
    ? {
        ...(svg ? { svg } : {}),
        frames,
        ...(input.frameIdPath ?? home?.frameIdPath ? { frameIdPath: input.frameIdPath ?? home?.frameIdPath } : {}),
        ...(input.defaultFrameId ?? home?.defaultFrameId ? { defaultFrameId: input.defaultFrameId ?? home?.defaultFrameId } : {}),
        width,
        height,
        ...(hotspots ? { hotspots } : {}),
      }
    : {
        svg: svg ?? '',
        width,
        height,
        ...(hotspots ? { hotspots } : {}),
      };

  const actions = Array.isArray(input.actions ?? baseDef?.actions)
    ? [...(input.actions ?? baseDef?.actions ?? [])]
    : undefined;
  const timers = Array.isArray(input.timers ?? baseDef?.timers)
    ? [...(input.timers ?? baseDef?.timers ?? [])]
    : undefined;

  return {
    id: (input.id ?? baseDef?.id ?? 'custom-widget').trim() || 'custom-widget',
    ...(input.version ?? baseDef?.version ? { version: input.version ?? baseDef?.version } : {}),
    layouts: {
      ...(baseDef?.layouts ?? {}),
      homeScreen,
    },
    ...(actions?.length ? { actions } : {}),
    ...(timers?.length ? { timers } : {}),
    ...(input.metadata || baseDef?.metadata ? { metadata: { ...(baseDef?.metadata ?? {}), ...(input.metadata ?? {}) } } : {}),
  };
}

export function validateWidgetDefinition(
  definition: SvgTemplateDefinition,
  state: SvgTemplateState,
): WidgetValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const home = definition.layouts?.homeScreen;

  if (!home) {
    errors.push('Widget definition requires a layouts.homeScreen object.');
    return { valid: false, errors, warnings, resolvedSvg: '' };
  }

  if (typeof home.width !== 'number' || !Number.isFinite(home.width) || home.width <= 0) {
    errors.push('homeScreen.width must be a positive number.');
  }
  if (typeof home.height !== 'number' || !Number.isFinite(home.height) || home.height <= 0) {
    errors.push('homeScreen.height must be a positive number.');
  }

  const frames = home.frames ?? [];
  const hasFrames = Array.isArray(frames) && frames.length > 0;
  const hasSvg = typeof home.svg === 'string' && home.svg.trim().length > 0;
  if (!hasSvg && !hasFrames) {
    errors.push('homeScreen must define an svg string or at least one frame.');
  }

  const rawStrings: string[] = [];
  if (typeof home.svg === 'string') rawStrings.push(home.svg);
  for (const frame of frames) {
    if (typeof frame.svg === 'string') rawStrings.push(frame.svg);
  }

  for (const markup of rawStrings) {
    if (/<script\b/i.test(markup)) errors.push('Widget SVG cannot contain <script> elements.');
    if (/<foreignObject\b/i.test(markup)) errors.push('Widget SVG cannot contain <foreignObject> elements.');
    if (/\son[a-z]+\s*=/i.test(markup)) errors.push('Widget SVG cannot contain inline event handlers.');
    if (/javascript:/i.test(markup)) errors.push('Widget SVG cannot contain javascript: URIs.');
    if (!/<svg\b/i.test(markup)) errors.push('Widget SVG markup must contain a root <svg> element.');
    if (/\bvar\s*\(\s*--/i.test(markup)) {
      warnings.push('CSS var(--...) is not supported by native SwiftDraw/AndroidSVG renderers; use inline hex colors instead.');
    }
  }

  let resolvedSvg = '';
  let resolvedHotspots: SvgTemplateHotspot[] = home.hotspots ?? [];
  if (!errors.length) {
    try {
      const record = createTemplateActivityRecord(definition, state, { activityId: 'validation-preview' });
      const resolved = resolveTemplateSurface(record, 'homeScreen');
      resolvedSvg = resolved?.svg ?? '';
      resolvedHotspots = resolved?.hotspots ?? resolvedHotspots;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (resolvedSvg) {
    if (!/<svg\b/i.test(resolvedSvg)) {
      errors.push('Resolved SVG output does not contain an <svg> element.');
    }
    if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(resolvedSvg)) {
      warnings.push('Resolved SVG contains an unescaped & character; escape ampersands as &amp; so native XML parsers succeed.');
    }
    if (/\bvar\s*\(\s*--/i.test(resolvedSvg)) {
      warnings.push('Resolved SVG uses CSS var(--...), which native widget renderers cannot resolve.');
    }
  }

  const actionIds = new Set((definition.actions ?? []).map((a) => a.id));
  if ((home.hotspots ?? []).length > MAX_WIDGET_HOTSPOTS) {
    errors.push(`A widget surface can have at most ${MAX_WIDGET_HOTSPOTS} interactive hotspots (iOS and Android Home Screen limit).`);
  }
  for (const frame of frames) {
    if ((frame.hotspots ?? []).length > MAX_WIDGET_HOTSPOTS) {
      errors.push(`Frame "${frame.id}" can have at most ${MAX_WIDGET_HOTSPOTS} interactive hotspots (iOS and Android Home Screen limit).`);
    }
  }
  if (resolvedHotspots.length > MAX_WIDGET_HOTSPOTS) {
    errors.push(`A widget surface can have at most ${MAX_WIDGET_HOTSPOTS} interactive hotspots (iOS and Android Home Screen limit).`);
  }
  const allHotspots = [
    ...(home.hotspots ?? []),
    ...frames.flatMap((f) => f.hotspots ?? []),
    ...resolvedHotspots,
  ];
  const seenHotspots = new Set<string>();
  for (const hotspot of allHotspots) {
    const key = `${hotspot.id}:${hotspot.actionId}:${hotspot.x}:${hotspot.y}:${hotspot.width}:${hotspot.height}`;
    if (seenHotspots.has(key)) continue;
    seenHotspots.add(key);

    if (
      hotspot.x < 0 ||
      hotspot.y < 0 ||
      hotspot.width <= 0 ||
      hotspot.height <= 0 ||
      hotspot.x + hotspot.width > home.width + 0.5 ||
      hotspot.y + hotspot.height > home.height + 0.5
    ) {
      warnings.push(`Hotspot "${hotspot.id}" extends outside 0..${home.width} x 0..${home.height}.`);
    }
    if (hotspot.role !== 'link' && !actionIds.has(hotspot.actionId)) {
      warnings.push(`Hotspot "${hotspot.id}" references unknown actionId "${hotspot.actionId}".`);
    }
  }

  return {
    valid: errors.length === 0,
    errors: [...new Set(errors)],
    warnings: [...new Set(warnings)],
    resolvedSvg,
  };
}
