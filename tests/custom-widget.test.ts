import { beforeEach, describe, expect, test } from 'bun:test';
import {
  CapgoWidgetKit,
  resolveTemplateSurface,
  type SvgTemplateDefinition,
} from '@capgo/capacitor-widget-kit';

if (!('localStorage' in globalThis)) {
  const mem = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() { return mem.size; },
    clear: () => mem.clear(),
    getItem: (k: string) => mem.get(k) ?? null,
    key: (i: number) => [...mem.keys()][i] ?? null,
    removeItem: (k: string) => { mem.delete(k); },
    setItem: (k: string, v: string) => { mem.set(k, String(v)); },
  };
}

const { customWidgetStore } = await import('../src/widget/custom');
const { STARTER_WIDGETS } = await import('../src/widget/templates');
const {
  findRawSvgSecurityErrors,
  normalizeWidgetInput,
  sanitizeSvgMarkup,
  svgToDataUri,
  validateWidgetDefinition,
} = await import('../src/widget/validate');
const { widget: widgetCapGroup } = await import('../src/apps/capabilities/widget');
const { runTool } = await import('../src/ai/tools');
const { peekWidgetLaunch, acknowledgeWidgetLaunch } = await import('../src/widget/sync');
const { appStore } = await import('../src/apps/store');

function cap(name: string) {
  const found = widgetCapGroup.capabilities.find((c) => c.name === name);
  if (!found) throw new Error(`Missing capability ${name}`);
  return found;
}

function makeAppCtx(id: string, name = 'App') {
  return {
    app: {
      id,
      name,
      emoji: '✨',
      color: '#0a84ff',
      description: '',
      createdAt: 1,
      updatedAt: 1,
      version: 1,
    },
    native: false,
    emit: () => undefined,
    onDispose: () => undefined,
    host: {
      goHome: () => undefined,
      openEditor: () => undefined,
      requestSecret: async () => ({ saved: false }),
    },
  };
}

describe('custom widgets bidirectional CapgoWidgetKit integration', () => {
  beforeEach(() => {
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
  });

  test('template widget bidirectional round-trip via CapgoWidgetKit', async () => {
    const water = STARTER_WIDGETS[0];
    const created = await customWidgetStore.create({
      id: 'bidir-water',
      name: water.name,
      emoji: water.emoji,
      color: water.color,
      description: water.description,
      size: water.size,
      backgroundColor: water.backgroundColor,
      definition: water.definition,
      state: { cups: 2, goal: 8 },
    });
    expect(created.revision).toBe(1);

    // Verify plugin stored the active template activity and resolves SVG placeholders
    const stored = await CapgoWidgetKit.getTemplateActivity({ activityId: 'bidir-water' });
    expect(stored.activity).not.toBeNull();
    const resolvedBefore = resolveTemplateSurface(stored.activity!, 'homeScreen');
    expect(resolvedBefore?.svg).toContain('>2<');

    // Simulate Home Screen widget tap directly through CapgoWidgetKit (widget -> app)
    const tapResult = await CapgoWidgetKit.performTemplateAction({
      activityId: 'bidir-water',
      actionId: 'add-cup',
      sourceId: 'plus-one',
    });
    expect(tapResult.activity.state.cups).toBe(3);
    expect(tapResult.activity.revision).toBe(2);

    // Reconcile pulls the Home Screen mutation back into Forgr's store
    const changed = await customWidgetStore.reconcileFromNative('bidir-water');
    expect(changed.length).toBe(1);
    expect(customWidgetStore.require('bidir-water').state.cups).toBe(3);
    expect(customWidgetStore.require('bidir-water').revision).toBe(2);

    // Verify unacknowledged event exists and can be acknowledged
    const pending = await customWidgetStore.listPendingEvents(['bidir-water']);
    expect(pending).toHaveLength(1);
    expect(pending[0].actionId).toBe('add-cup');
    await customWidgetStore.acknowledgeEvents([pending[0].eventId]);
    expect(await customWidgetStore.listPendingEvents(['bidir-water'])).toHaveLength(0);

    // App -> Widget push updates CapgoWidgetKit state
    await customWidgetStore.setState('bidir-water', { cups: 6 }, true);
    const afterPush = await CapgoWidgetKit.getTemplateActivity({ activityId: 'bidir-water' });
    expect(afterPush.activity?.state.cups).toBe(6);
    const resolvedAfter = resolveTemplateSurface(afterPush.activity!, 'homeScreen');
    expect(resolvedAfter?.svg).toContain('>6<');
  });

  test('native widget session bidirectional messaging via CapgoWidgetKit', async () => {
    const session = await CapgoWidgetKit.startWidgetSession({
      widgetId: 'custom-session-1',
      kind: 'ForgrCustomWidget',
      state: { ready: true },
    });
    expect(session.session.widgetId).toBe('custom-session-1');

    // App -> Widget message
    const appMsg = await CapgoWidgetKit.sendWidgetMessage({
      widgetId: 'custom-session-1',
      direction: 'appToWidget',
      name: 'sync',
      payload: { count: 10 },
      expectsResponse: true,
    });
    expect(appMsg.message.direction).toBe('appToWidget');
    expect(appMsg.message.status).toBe('pending');

    const appToWidgetList = await CapgoWidgetKit.listWidgetMessages({
      widgetId: 'custom-session-1',
      direction: 'appToWidget',
      pendingOnly: true,
    });
    expect(appToWidgetList.messages).toHaveLength(1);

    const completed = await CapgoWidgetKit.completeWidgetMessage({
      messageId: appMsg.message.messageId,
      response: { synced: true },
    });
    expect(completed.message?.status).toBe('completed');
    expect(completed.message?.response).toEqual({ synced: true });

    // Widget -> App message picked up by peekWidgetLaunch
    await CapgoWidgetKit.sendWidgetMessage({
      widgetId: 'custom-session-1',
      direction: 'widgetToApp',
      name: 'open',
      payload: { appId: '', widgetId: 'bidir-water', actionId: 'open', sourceId: 'card' },
      expectsResponse: false,
    });
    const launch = await peekWidgetLaunch();
    expect(launch?.widgetId).toBe('bidir-water');
    expect(launch?.appId).toBe('');
    await acknowledgeWidgetLaunch(launch!.messageIds);
    expect(await peekWidgetLaunch()).toBeUndefined();
  });

  test('all 4 starter templates validate cleanly and execute declarative actions', async () => {
    for (const tpl of STARTER_WIDGETS) {
      const check = validateWidgetDefinition(tpl.definition, tpl.state);
      expect(check.valid).toBe(true);
      expect(check.errors).toEqual([]);
      expect(check.warnings).toEqual([]);
      expect(check.resolvedSvg).toContain('<svg');
    }

    // Water Tracker: +1 and Reset
    const water = await customWidgetStore.create({ ...STARTER_WIDGETS[0], id: 'w1' });
    let res = await customWidgetStore.performAction(water.id, 'add-cup', 'plus-one');
    expect(res.widget.state.cups).toBe(4);
    res = await customWidgetStore.performAction(water.id, 'reset-cups', 'reset');
    expect(res.widget.state.cups).toBe(0);

    // Scoreboard: +1 Me, +1 Them, Reset
    const score = await customWidgetStore.create({ ...STARTER_WIDGETS[1], id: 's1' });
    res = await customWidgetStore.performAction(score.id, 'score-me', 'plus-me');
    expect(res.widget.state.me).toBe(5);
    res = await customWidgetStore.performAction(score.id, 'score-them', 'plus-them');
    expect(res.widget.state.them).toBe(3);
    res = await customWidgetStore.performAction(score.id, 'reset-score', 'reset');
    expect(res.widget.state.me).toBe(0);
    expect(res.widget.state.them).toBe(0);

    // Focus Timer: toggle running -> paused -> reset
    const focus = await customWidgetStore.create({ ...STARTER_WIDGETS[2], id: 'f1' });
    res = await customWidgetStore.performAction(focus.id, 'toggle-timer', 'toggle');
    expect(res.widget.timers.focus.status).toBe('running');
    await new Promise((resolve) => setTimeout(resolve, 5));
    res = await customWidgetStore.performAction(focus.id, 'toggle-timer', 'toggle');
    expect(res.widget.timers.focus.status).toBe('paused');
    res = await customWidgetStore.performAction(focus.id, 'reset-timer', 'reset');
    expect(res.widget.timers.focus.status).toBe('idle');

    // Mood Mode: cycles focus -> break -> deep -> focus
    const mood = await customWidgetStore.create({ ...STARTER_WIDGETS[3], id: 'm1' });
    res = await customWidgetStore.performAction(mood.id, 'next-mode', 'cycle');
    expect(res.widget.state.frame).toBe('break');
    res = await customWidgetStore.performAction(mood.id, 'next-mode', 'cycle');
    expect(res.widget.state.frame).toBe('deep');
    res = await customWidgetStore.performAction(mood.id, 'next-mode', 'cycle');
    expect(res.widget.state.frame).toBe('focus');
  });

  test('SVG sanitizer and validator enforce safety and native renderer rules', () => {
    const dirtySvg = '<svg viewBox="0 0 170 170" onclick="alert(1)"><script>evil()</script><foreignObject><div>x</div></foreignObject><a href="javascript:alert(2)"><rect width="10" height="10"/></a></svg>';
    expect(findRawSvgSecurityErrors({ svg: dirtySvg }).length).toBeGreaterThanOrEqual(4);

    const sanitized = sanitizeSvgMarkup(dirtySvg);
    expect(sanitized).not.toContain('<script');
    expect(sanitized).not.toContain('<foreignObject');
    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('javascript:');

    const dataUri = svgToDataUri(dirtySvg);
    expect(dataUri.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(dataUri)).not.toContain('<script');

    const badDef: SvgTemplateDefinition = {
      id: 'warn-test',
      layouts: {
        homeScreen: {
          width: 170,
          height: 170,
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect fill="var(--bg)" /><text>A & B</text></svg>',
          hotspots: [{ id: 'out', actionId: 'missing-action', x: 150, y: 150, width: 40, height: 40 }],
        },
      },
    };
    const res = validateWidgetDefinition(badDef, {});
    expect(res.valid).toBe(true);
    expect(res.warnings.some((w) => w.includes('var(--'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('unescaped &'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('extends outside'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('unknown actionId'))).toBe(true);

    const normalized = normalizeWidgetInput({
      size: 'small',
      svg: '<svg><rect width="170" height="170" fill="#111" /></svg>',
    });
    expect(normalized.layouts.homeScreen?.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(normalized.layouts.homeScreen?.svg).toContain('viewBox="0 0 170 170"');
  });

  test('mapp.widget capability CRUD, native sync, and cross-app isolation', async () => {
    const ctxA = makeAppCtx('appA', 'Tool A');
    const ctxB = makeAppCtx('appB', 'Tool B');

    const setRes = (await cap('widget.set').run({
      name: 'Habits Widget',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="10" y="30">{{state.done}}</text></svg>',
      hotspots: [{ id: 'inc', actionId: 'inc', x: 0, y: 0, width: 170, height: 170, label: 'Done' }],
      actions: [{ id: 'inc', patches: [{ op: 'increment', path: 'done', amount: 1 }] }],
      state: { done: 1 },
    }, ctxA)) as { id: string; revision: number; state: { done: number } };

    expect(setRes.id).toBe('app-appA');
    expect(setRes.state.done).toBe(1);

    await cap('widget.setState').run({ state: { done: 5 }, opts: { merge: true } }, ctxA);
    const gotA = (await cap('widget.get').run({}, ctxA)) as { state: { done: number } };
    expect(gotA.state.done).toBe(5);

    // Home Screen tap via CapgoWidgetKit propagates back to appA
    await CapgoWidgetKit.performTemplateAction({ activityId: 'app-appA', actionId: 'inc', sourceId: 'inc' });
    const eventsA = (await cap('widget.events').run({}, ctxA)) as { events: Array<{ eventId: string; actionId: string; state: { done: number } }> };
    expect(eventsA.events).toHaveLength(1);
    expect(eventsA.events[0].state.done).toBe(6);

    await cap('widget.ack').run({ eventIds: [eventsA.events[0].eventId] }, ctxA);
    const afterAck = (await cap('widget.events').run({}, ctxA)) as { events: unknown[] };
    expect(afterAck.events).toHaveLength(0);

    // App B cannot access or mutate App A's widget even by passing App A's id
    await expect(cap('widget.get').run({ id: 'app-appA' }, ctxB)).rejects.toThrow('does not belong');
    await expect(cap('widget.setState').run({ state: { done: 99 }, opts: { id: 'app-appA' } }, ctxB)).rejects.toThrow('does not belong');
    await expect(cap('widget.remove').run({ id: 'app-appA' }, ctxB)).rejects.toThrow('does not belong');

    // App B's own scoped widget does not affect App A
    const gotBDefault = await cap('widget.get').run({}, ctxB);
    expect(gotBDefault).toBeNull();

    // App A can remove its own widget
    await cap('widget.remove').run({}, ctxA);
    expect(await cap('widget.get').run({}, ctxA)).toBeNull();
  });

  test('AI widget tools and restricted link isolation', async () => {
    const opened: string[] = [];
    const ctx = {
      openApp: async () => undefined,
      openWidget: async (id: string) => { opened.push(id); },
      settle: async () => undefined,
    };

    const createdOut = JSON.parse(await runTool('create_widget', {
      name: 'Coffee Counter',
      emoji: '☕️',
      color: '#f59e0b',
      description: 'Counts cups of coffee.',
      size: 'small',
      backgroundColor: '#1b1410',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="16" y="60">{{state.cups}}</text></svg>',
      hotspots: [{ id: 'add', actionId: 'add', x: 12, y: 110, width: 146, height: 44, label: '+1 Coffee', role: 'button' }],
      actions_json: JSON.stringify([{ id: 'add', patches: [{ op: 'increment', path: 'cups', amount: 1 }] }]),
      state_json: JSON.stringify({ cups: 1 }),
    }, ctx)) as { ok: boolean; id: string; warnings: string[] | 'none' };

    expect(createdOut.ok).toBe(true);
    expect(createdOut.warnings).toBe('none');
    expect(opened).toEqual([createdOut.id]);

    const listed = JSON.parse(await runTool('list_widgets', {}, ctx)) as Array<{ id: string; name: string }>;
    expect(listed.some((w) => w.id === createdOut.id && w.name === 'Coffee Counter')).toBe(true);

    const updatedOut = JSON.parse(await runTool('update_widget', {
      id: createdOut.id,
      state_json: JSON.stringify({ cups: 3 }),
    }, ctx)) as { ok: boolean; revision: number };
    expect(updatedOut.ok).toBe(true);
    expect(updatedOut.revision).toBe(2);

    const readBack = JSON.parse(await runTool('read_widget', { id: createdOut.id }, ctx)) as { state: { cups: number } };
    expect(readBack.state.cups).toBe(3);

    // Restricted link run cannot touch the pre-existing widget, but can create & update its own
    const restrictedCtx = {
      openApp: async () => undefined,
      openWidget: async () => undefined,
      settle: async () => undefined,
      restricted: { createdIds: new Set<string>(), createdWidgetIds: new Set<string>() },
    };
    await expect(runTool('read_widget', { id: createdOut.id }, restrictedCtx)).rejects.toThrow('only change the widget');
    await expect(runTool('list_widgets', {}, restrictedCtx)).rejects.toThrow('not available');

    const linkWidget = JSON.parse(await runTool('create_widget', {
      name: 'Link Widget',
      emoji: '🔗',
      color: '#0ea5e9',
      description: 'From link.',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="16" y="60">{{state.v}}</text></svg>',
      state_json: JSON.stringify({ v: 1 }),
    }, restrictedCtx)) as { id: string };

    const readOwn = JSON.parse(await runTool('read_widget', { id: linkWidget.id }, restrictedCtx)) as { id: string };
    expect(readOwn.id).toBe(linkWidget.id);

    // Also cannot link to an app not created in this restricted run
    expect(appStore.list()).toBeDefined();
    await expect(runTool('create_widget', {
      name: 'Evil Link Widget',
      emoji: '🚫',
      color: '#ff3b30',
      description: 'Blocked.',
      size: 'small',
      appId: 'someone-elses-app',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect width="170" height="170"/></svg>',
      state_json: JSON.stringify({}),
    }, restrictedCtx)).rejects.toThrow('only link to an app they created');
  });
});
