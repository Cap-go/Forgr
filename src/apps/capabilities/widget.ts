import {
  CapgoWidgetKit,
  type JsonObject,
  type SvgTemplateActionDefinition,
  type SvgTemplateFrame,
  type SvgTemplateHotspot,
  type SvgTemplateState,
  type SvgTemplateTimerDefinition,
} from '@capgo/capacitor-widget-kit';
import { assertSafeWidgetId, customWidgetStore } from '../../widget/custom';
import {
  findRawSvgSecurityErrors,
  normalizeHexColor,
  normalizeWidgetInput,
  normalizeWidgetSize,
  validateWidgetDefinition,
} from '../../widget/validate';
import type { CapabilityContext, CapabilityGroup } from './types';
import { obj, optStr, str } from './util';

export function resolveAppWidgetId(ctx: CapabilityContext, requestedId?: string): string {
  const base = assertSafeWidgetId(`app-${ctx.app.id}`);
  const trimmed = requestedId?.trim();
  if (!trimmed) {
    if (customWidgetStore.get(base)?.appId === ctx.app.id) return base;
    const linked = customWidgetStore.forApp(ctx.app.id);
    if (linked.length) return assertSafeWidgetId(linked[0].id);
    if (!customWidgetStore.get(base)) return base;
    for (let i = 2; i < 1000; i += 1) {
      const candidate = assertSafeWidgetId(`${base}-${i}`);
      if (!customWidgetStore.get(candidate)) return candidate;
    }
    throw new Error('Could not allocate an available widget id.');
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(`Invalid widget id "${trimmed}".`);
  }
  const existing = customWidgetStore.get(trimmed);
  if (existing) {
    if (existing.appId !== ctx.app.id) {
      throw new Error(`Widget "${trimmed}" does not belong to this tool.`);
    }
    return assertSafeWidgetId(existing.id);
  }
  if (trimmed === base || trimmed.startsWith(`${base}-`)) return assertSafeWidgetId(trimmed);
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return assertSafeWidgetId(slug ? `${base}-${slug}` : base);
}

function ownedWidgetOrNull(ctx: CapabilityContext, id: string) {
  const widget = customWidgetStore.get(id);
  if (!widget) return null;
  if (widget.appId !== ctx.app.id) {
    throw new Error(`Widget "${id}" does not belong to this tool.`);
  }
  return widget;
}

function assertPlainStateObject(value: unknown, label: string): SvgTemplateState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`"${label}" must be a plain JSON object.`);
  }
  return value as SvgTemplateState;
}

export const widget: CapabilityGroup = {
  group: 'widget',
  plugin: '@capgo/capacitor-widget-kit',
  summary: 'interactive Home Screen widgets synced both ways',
  capabilities: [
    {
      name: 'widget.set',
      signature: '({ id?, name?, emoji?, color?, size?, backgroundColor?, svg?, frames?, frameIdPath?, defaultFrameId?, width?, height?, hotspots?, actions?, timers?, state? }) -> { id, revision, state, timers }',
      doc: 'create or update Home Screen widget',
      run: async (args, ctx) => {
        await customWidgetStore.load();
        const id = resolveAppWidgetId(ctx, optStr(args, 'id'));
        ownedWidgetOrNull(ctx, id);
        const rawErrors = findRawSvgSecurityErrors({
          svg: args.svg,
          frames: args.frames,
        });
        if (rawErrors.length) throw new Error(rawErrors.join(' '));

        const hasExplicitState = args.state !== undefined;
        const explicitState = hasExplicitState ? assertPlainStateObject(args.state, 'state') : undefined;

        const saved = await customWidgetStore.upsertWith(id, (existing) => {
          if (existing && existing.appId !== ctx.app.id) {
            throw new Error(`Widget "${id}" does not belong to this tool.`);
          }
          const size = normalizeWidgetSize(args.size, existing?.size ?? 'medium');
          const definition = normalizeWidgetInput({
            id,
            size,
            svg: typeof args.svg === 'string' ? args.svg : existing?.definition.layouts.homeScreen?.svg,
            frames: Array.isArray(args.frames) ? (args.frames as SvgTemplateFrame[]) : existing?.definition.layouts.homeScreen?.frames,
            frameIdPath: optStr(args, 'frameIdPath') ?? existing?.definition.layouts.homeScreen?.frameIdPath,
            defaultFrameId: optStr(args, 'defaultFrameId') ?? existing?.definition.layouts.homeScreen?.defaultFrameId,
            width: typeof args.width === 'number' ? args.width : existing?.definition.layouts.homeScreen?.width,
            height: typeof args.height === 'number' ? args.height : existing?.definition.layouts.homeScreen?.height,
            hotspots: Array.isArray(args.hotspots) ? (args.hotspots as SvgTemplateHotspot[]) : existing?.definition.layouts.homeScreen?.hotspots,
            actions: Array.isArray(args.actions) ? (args.actions as SvgTemplateActionDefinition[]) : existing?.definition.actions,
            timers: Array.isArray(args.timers) ? (args.timers as SvgTemplateTimerDefinition[]) : existing?.definition.timers,
          });
          const validationState = explicitState ?? existing?.state ?? {};
          const check = validateWidgetDefinition(definition, validationState);
          if (!check.valid) throw new Error(check.errors.join(' '));

          return {
            name: optStr(args, 'name') ?? existing?.name ?? ctx.app.name,
            emoji: optStr(args, 'emoji') ?? existing?.emoji ?? ctx.app.emoji,
            color: normalizeHexColor(args.color, existing?.color ?? ctx.app.color),
            size,
            appId: ctx.app.id,
            backgroundColor: normalizeHexColor(args.backgroundColor, existing?.backgroundColor ?? '#1c1c1e'),
            definition,
            ...(hasExplicitState ? { state: explicitState } : {}),
            ...(!existing ? { origin: 'app' as const } : {}),
          };
        }, { reconcileBeforeRead: !hasExplicitState });
        return {
          id: saved.id,
          revision: saved.revision,
          state: saved.state,
          timers: saved.timers,
        };
      },
    },
    {
      name: 'widget.setState',
      params: ['state', 'opts'],
      signature: '(state, opts?: { id?, merge? }) -> { id, revision, state, timers }',
      doc: 'push state to widget',
      run: async (args, ctx) => {
        await customWidgetStore.load();
        const opts = obj(args, 'opts');
        const id = resolveAppWidgetId(ctx, optStr(opts, 'id') ?? optStr(args, 'id'));
        const existing = ownedWidgetOrNull(ctx, id);
        if (!existing) throw new Error(`Widget "${id}" does not exist yet. Call mapp.widget.set first.`);
        const nextState = assertPlainStateObject(args.state, 'state');
        const updated = await customWidgetStore.setState(id, nextState, opts.merge !== false, {
          expectedAppId: ctx.app.id,
        });
        return {
          id: updated.id,
          revision: updated.revision,
          state: updated.state,
          timers: updated.timers,
        };
      },
    },
    {
      name: 'widget.get',
      params: ['id'],
      signature: '(id?) -> { id, name, size, state, timers, revision, updatedAt } | null',
      run: async (args, ctx) => {
        await customWidgetStore.load();
        const id = resolveAppWidgetId(ctx, optStr(args, 'id'));
        await customWidgetStore.reconcileFromNative(id);
        const widgetRecord = ownedWidgetOrNull(ctx, id);
        if (!widgetRecord) return null;
        return {
          id: widgetRecord.id,
          name: widgetRecord.name,
          size: widgetRecord.size,
          state: widgetRecord.state,
          timers: widgetRecord.timers,
          revision: widgetRecord.revision,
          updatedAt: widgetRecord.updatedAt,
        };
      },
    },
    {
      name: 'widget.events',
      signature: '(opts?: { id?, unacknowledgedOnly? }) -> { events }',
      events: ['widget.action'],
      run: async (args, ctx) => {
        await customWidgetStore.load();
        const requestedId = optStr(args, 'id');
        let ownedIds: string[];
        if (requestedId) {
          const id = resolveAppWidgetId(ctx, requestedId);
          const widgetRecord = ownedWidgetOrNull(ctx, id);
          if (!widgetRecord) return { events: [] };
          await customWidgetStore.reconcileFromNative(id);
          if (!ownedWidgetOrNull(ctx, id)) return { events: [] };
          ownedIds = [id];
        } else {
          if (!customWidgetStore.forApp(ctx.app.id).length) return { events: [] };
          await customWidgetStore.reconcileFromNative();
          const ownedAfter = customWidgetStore.forApp(ctx.app.id);
          if (!ownedAfter.length) return { events: [] };
          ownedIds = ownedAfter.map((w) => w.id);
        }
        const unacknowledgedOnly = args.unacknowledgedOnly !== false;
        const { events } = await CapgoWidgetKit.listTemplateEvents({
          ...(ownedIds.length === 1 ? { activityId: ownedIds[0] } : {}),
          unacknowledgedOnly,
        }).catch(() => ({ events: [] }));
        const stillOwnedSet = new Set(
          requestedId
            ? (ownedWidgetOrNull(ctx, ownedIds[0]) ? [ownedIds[0]] : [])
            : customWidgetStore.forApp(ctx.app.id).map((w) => w.id),
        );
        return { events: events.filter((e) => stillOwnedSet.has(e.activityId)) };
      },
    },
    {
      name: 'widget.ack',
      params: ['eventIds'],
      signature: '(eventIds?: string[]) -> true',
      run: async (args, ctx) => {
        await customWidgetStore.load();
        const ownedIds = customWidgetStore.forApp(ctx.app.id).map((w) => w.id);
        if (!ownedIds.length) return true;
        if (Array.isArray(args.eventIds)) {
          const requested = args.eventIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
          if (!requested.length) return true;
          const pending = await customWidgetStore.listPendingEvents(ownedIds);
          const currentOwnedSet = new Set(customWidgetStore.forApp(ctx.app.id).map((w) => w.id));
          const allowedEventIds = new Set(
            pending.filter((e) => currentOwnedSet.has(e.activityId)).map((e) => e.eventId),
          );
          const safeIds = requested.filter((id) => allowedEventIds.has(id));
          await customWidgetStore.acknowledgeEvents(safeIds);
          return true;
        }
        for (const id of ownedIds) {
          if (customWidgetStore.get(id)?.appId !== ctx.app.id) continue;
          await customWidgetStore.acknowledgeEvents([], id);
        }
        return true;
      },
    },
    {
      name: 'widget.perform',
      params: ['actionId', 'opts'],
      signature: '(actionId, opts?: { id?, sourceId?, payload? }) -> { state, timers, event }',
      run: async (args, ctx) => {
        await customWidgetStore.load();
        const actionId = str(args, 'actionId');
        const opts = obj(args, 'opts');
        const id = resolveAppWidgetId(ctx, optStr(opts, 'id') ?? optStr(args, 'id'));
        const existing = ownedWidgetOrNull(ctx, id);
        if (!existing) throw new Error(`Widget "${id}" does not exist yet.`);
        const sourceId = optStr(opts, 'sourceId');
        const payload = opts.payload && typeof opts.payload === 'object' && !Array.isArray(opts.payload)
          ? (opts.payload as JsonObject)
          : undefined;
        const result = await customWidgetStore.performAction(id, actionId, sourceId, payload, {
          expectedAppId: ctx.app.id,
        });
        return {
          state: result.widget.state,
          timers: result.widget.timers,
          event: result.event,
        };
      },
    },
    {
      name: 'widget.remove',
      params: ['id'],
      signature: '(id?) -> true',
      run: async (args, ctx) => {
        await customWidgetStore.load();
        const id = resolveAppWidgetId(ctx, optStr(args, 'id'));
        const existing = ownedWidgetOrNull(ctx, id);
        if (existing) await customWidgetStore.delete(id, { expectedAppId: ctx.app.id });
        return true;
      },
    },
  ],
};
