import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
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

const { CustomWidgetStore, customWidgetStore } = await import('../src/widget/custom');
type WidgetKitAdapter = import('../src/widget/custom').WidgetKitAdapter;
const { STARTER_WIDGETS } = await import('../src/widget/templates');
const {
  MAX_WIDGET_HOTSPOTS,
  ensureSvgRoot,
  findRawSvgSecurityErrors,
  normalizeWidgetInput,
  parseSvgViewBox,
  sanitizeSvgMarkup,
  svgToDataUri,
  validateWidgetDefinition,
  widgetHotspotSignature,
} = await import('../src/widget/validate');
const { AppBridge } = await import('../src/apps/bridge');
const { runtimeSource } = await import('../src/apps/runtime');
const { widget: widgetCapGroup, resolveAppWidgetId } = await import('../src/apps/capabilities/widget');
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
    const opened: Array<{ id: string; explicit?: boolean }> = [];
    const ctx = {
      openApp: async () => undefined,
      openWidget: async (id: string, explicit?: boolean) => { opened.push({ id, explicit }); },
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
    expect(opened).toEqual([{ id: createdOut.id, explicit: false }]);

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

    // Size-only update preserves existing layout canvas dimensions aligned with SVG viewBox
    await runTool('update_widget', { id: createdOut.id, size: 'medium' }, ctx);
    const resized = customWidgetStore.require(createdOut.id);
    expect(resized.size).toBe('medium');
    expect(resized.definition.layouts.homeScreen?.width).toBe(170);
    expect(resized.definition.layouts.homeScreen?.height).toBe(170);

    // Explicit open_widget requests visible preview even while chat sheet is open
    await runTool('open_widget', { id: createdOut.id }, ctx);
    expect(opened.at(-1)).toEqual({ id: createdOut.id, explicit: true });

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

  test('preserves AI-created app-owned widget IDs and blocks path traversal', async () => {
    const mockApp = makeAppCtx('appHydrate', 'Hydrate').app;
    const loadAppSpy = spyOn(appStore, 'load').mockResolvedValue([mockApp]);
    const requireAppSpy = spyOn(appStore, 'require').mockImplementation((id: string) => {
      if (id === mockApp.id) return mockApp;
      throw new Error(`No app with id "${id}".`);
    });
    const ctxOwner = makeAppCtx(mockApp.id, 'Hydrate');
    const ctxOther = makeAppCtx('otherApp', 'Other');

    try {
      const createdOut = JSON.parse(await runTool('create_widget', {
        name: 'Hydrate AI Widget',
        emoji: '💧',
        color: '#0ea5e9',
        description: 'Linked widget',
        size: 'small',
        appId: mockApp.id,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="16" y="60">{{state.cups}}</text></svg>',
        hotspots: [{ id: 'add', actionId: 'add', x: 0, y: 0, width: 170, height: 170, label: '+1', role: 'button' }],
        actions_json: JSON.stringify([{ id: 'add', patches: [{ op: 'increment', path: 'cups', amount: 1 }] }]),
        state_json: JSON.stringify({ cups: 2 }),
      }, { openApp: async () => undefined, settle: async () => undefined })) as { id: string };

      // Owning app retains exact AI widget ID rather than app-<appId>-<widgetId>
      const gotById = (await cap('widget.get').run({ id: createdOut.id }, ctxOwner)) as { id: string; state: { cups: number } };
      expect(gotById.id).toBe(createdOut.id);
      expect(gotById.state.cups).toBe(2);

      // Omitting id resolves the app's linked AI widget automatically
      const gotDefault = (await cap('widget.get').run({}, ctxOwner)) as { id: string };
      expect(gotDefault.id).toBe(createdOut.id);

      const updatedState = (await cap('widget.setState').run({
        state: { cups: 5 },
        opts: { id: createdOut.id, merge: true },
      }, ctxOwner)) as { id: string; state: { cups: number } };
      expect(updatedState.id).toBe(createdOut.id);
      expect(updatedState.state.cups).toBe(5);

      const performed = (await cap('widget.perform').run({
        actionId: 'add',
        opts: { id: createdOut.id, sourceId: 'add' },
      }, ctxOwner)) as { state: { cups: number } };
      expect(performed.state.cups).toBe(6);

      // Other app cannot touch the AI-created widget ID or use path traversal
      await expect(cap('widget.get').run({ id: createdOut.id }, ctxOther)).rejects.toThrow('does not belong');
      await expect(cap('widget.set').run({
        id: `app-${ctxOther.app.id}-x/../${createdOut.id}`,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect width="170" height="170"/></svg>',
        state: {},
      }, ctxOther)).rejects.toThrow('Invalid widget id');
      await expect(customWidgetStore.create({
        id: '../escape',
        name: 'Bad',
        size: 'small',
        definition: STARTER_WIDGETS[0].definition,
        state: {},
      })).rejects.toThrow('Invalid widget id');

      await cap('widget.remove').run({ id: createdOut.id }, ctxOwner);
      expect(customWidgetStore.get(createdOut.id)).toBeUndefined();
    } finally {
      loadAppSpy.mockRestore();
      requireAppSpy.mockRestore();
    }
  });

  test('preserves live native Home Screen state across syncAll, partial setState, omitted-state set/update_widget, and handles setActive/rmdir failures', async () => {
    const ctx = makeAppCtx('syncApp', 'Sync Tool');
    await cap('widget.set').run({
      name: 'Sync Counter',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="16" y="60">{{state.cups}}</text></svg>',
      hotspots: [{ id: 'plus', actionId: 'add', x: 0, y: 0, width: 170, height: 170, label: '+1', role: 'button' }],
      actions: [{ id: 'add', patches: [{ op: 'increment', path: 'cups', amount: 1 }] }],
      state: { cups: 1, goal: 8 },
    }, ctx);

    // 1) Home Screen increments 1 -> 2, then syncAll() runs: must preserve native cups=2
    await CapgoWidgetKit.performTemplateAction({ activityId: 'app-syncApp', actionId: 'add', sourceId: 'plus' });
    await customWidgetStore.syncAll();
    expect(customWidgetStore.require('app-syncApp').state.cups).toBe(2);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'app-syncApp' })).activity?.state.cups).toBe(2);

    // 2) Home Screen increments 2 -> 3, then setState({ goal: 12 }, true): must preserve cups=3
    await CapgoWidgetKit.performTemplateAction({ activityId: 'app-syncApp', actionId: 'add', sourceId: 'plus' });
    await cap('widget.setState').run({ state: { goal: 12 }, opts: { merge: true } }, ctx);
    let nativeAfterMerge = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'app-syncApp' })).activity!;
    expect(nativeAfterMerge.state).toEqual({ cups: 3, goal: 12 });

    // 3) merge: false still replaces full state intentionally
    await cap('widget.setState').run({ state: { cups: 0 }, opts: { merge: false } }, ctx);
    nativeAfterMerge = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'app-syncApp' })).activity!;
    expect(nativeAfterMerge.state).toEqual({ cups: 0 });

    // 4) Home Screen increments 0 -> 1, then mapp.widget.set omits state: must preserve cups=1
    await CapgoWidgetKit.performTemplateAction({ activityId: 'app-syncApp', actionId: 'add', sourceId: 'plus' });
    await cap('widget.set').run({
      name: 'Renamed Sync Counter',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="16" y="60">{{state.cups}}</text></svg>',
      hotspots: [{ id: 'plus', actionId: 'add', x: 0, y: 0, width: 170, height: 170, label: '+1', role: 'button' }],
      actions: [{ id: 'add', patches: [{ op: 'increment', path: 'cups', amount: 1 }] }],
    }, ctx);
    expect(customWidgetStore.require('app-syncApp').state.cups).toBe(1);

    // 5) Home Screen increments 1 -> 2, then AI update_widget omits state_json: must preserve cups=2
    await CapgoWidgetKit.performTemplateAction({ activityId: 'app-syncApp', actionId: 'add', sourceId: 'plus' });
    await runTool('update_widget', { id: 'app-syncApp', name: 'Final Sync Name' }, {
      openApp: async () => undefined,
      settle: async () => undefined,
    });
    expect(customWidgetStore.require('app-syncApp').state.cups).toBe(2);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'app-syncApp' })).activity?.state.cups).toBe(2);

    // 6) Failed setActive does not commit activeId and remains retryable
    const second = await customWidgetStore.create({
      id: 'second-widget',
      name: 'Second',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    const spyStorage = spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('native unavailable');
    });
    try {
      await expect(customWidgetStore.setActive(second.id)).rejects.toThrow('Could not activate');
      expect(customWidgetStore.getActiveId()).toBe('app-syncApp');
    } finally {
      spyStorage.mockRestore();
    }
    await customWidgetStore.setActive(second.id);
    expect(customWidgetStore.getActiveId()).toBe(second.id);

    // 7) Non-ENOENT Filesystem.rmdir failure propagates and leaves widget retryable
    let rmdirShouldFail = true;
    let rmdirError: Error = new Error('Permission denied');
    const mockFs = {
      readdir: async () => ({ files: [] }),
      readFile: async () => ({ data: '' }),
      writeFile: async () => ({ uri: 'file://mock' }),
      rmdir: async () => {
        if (rmdirShouldFail) throw rmdirError;
      },
    };
    const isolatedStore = new CustomWidgetStore(mockFs);
    const fsCreated = await isolatedStore.create({
      id: 'fs-widget',
      name: 'FS Widget',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
    });
    await expect(isolatedStore.delete(fsCreated.id)).rejects.toThrow('Permission denied');
    expect(isolatedStore.get(fsCreated.id)).toBeDefined();

    // Absent directory error is ignored and allows deletion to finish
    rmdirError = Object.assign(new Error('Folder does not exist'), { code: 'OS-PLUG-FILE-0008' });
    await isolatedStore.delete(fsCreated.id);
    expect(isolatedStore.get(fsCreated.id)).toBeUndefined();

    // 8) Hotspot cap validation enforces MAX_WIDGET_HOTSPOTS across validation
    const manyHotspots = Array.from({ length: MAX_WIDGET_HOTSPOTS + 1 }, (_, i) => ({
      id: `h-${i}`,
      actionId: 'add-cup',
      x: 0,
      y: 0,
      width: 20,
      height: 20,
    }));
    const overLimit = validateWidgetDefinition(normalizeWidgetInput({
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect width="170" height="170"/></svg>',
      hotspots: manyHotspots,
      actions: STARTER_WIDGETS[0].definition.actions,
    }), { cups: 0 });
    expect(overLimit.valid).toBe(false);
    expect(overLimit.errors.some((e) => e.includes(`at most ${MAX_WIDGET_HOTSPOTS}`))).toBe(true);
  });

  test('protects default widget from link runs, deduplicates load/syncAll, recovers after unlink, parses viewBox origin, and suspends bridge events on unsubscribe', async () => {
    // 1) Restricted link create_widget must not override user's active Home Screen widget
    const userWidget = await customWidgetStore.create({
      id: 'user-active',
      name: 'User Default',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: true,
    });
    expect(customWidgetStore.getActiveId()).toBe(userWidget.id);

    const restrictedCtx = {
      openApp: async () => undefined,
      openWidget: async () => undefined,
      settle: async () => undefined,
      restricted: { createdIds: new Set<string>(), createdWidgetIds: new Set<string>() },
    };
    const linkCreated = JSON.parse(await runTool('create_widget', {
      name: 'Shared Link Widget',
      emoji: '🔗',
      color: '#0a84ff',
      description: 'From shared link.',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="16" y="60">{{state.v}}</text></svg>',
      state_json: JSON.stringify({ v: 1 }),
    }, restrictedCtx)) as { id: string };
    expect(customWidgetStore.getActiveId()).toBe(userWidget.id);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: linkCreated.id })).activity?.definition.metadata?.isDefault).toBe(false);

    // 2) Single-flight load() calls readdir only once for concurrent callers
    let readdirCount = 0;
    let releaseReaddir!: () => void;
    const gate = new Promise<void>((resolve) => { releaseReaddir = resolve; });
    const concurrentStore = new CustomWidgetStore({
      readdir: async () => {
        readdirCount += 1;
        await gate;
        return { files: [{ name: 'disk-1', type: 'directory', size: 0, mtime: 0, uri: 'file://disk-1' }] };
      },
      readFile: async () => ({
        data: JSON.stringify({
          id: 'disk-1',
          name: 'Disk Widget',
          emoji: '💾',
          color: '#0a84ff',
          description: '',
          size: 'small',
          backgroundColor: '#1c1c1e',
          definition: STARTER_WIDGETS[0].definition,
          state: { cups: 2, goal: 8 },
          timers: {},
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        }),
      }),
      writeFile: async () => ({ uri: 'file://mock' }),
      rmdir: async () => undefined,
    });
    const loadP1 = concurrentStore.load();
    const loadP2 = concurrentStore.load();
    releaseReaddir();
    const [list1, list2] = await Promise.all([loadP1, loadP2]);
    expect(readdirCount).toBe(1);
    expect(list1.map((w) => w.id)).toEqual(['disk-1']);
    expect(list2.map((w) => w.id)).toEqual(['disk-1']);

    // 3) syncAll skips updating native activities whose definition only differs in key order
    const beforeSyncRev = (await CapgoWidgetKit.getTemplateActivity({ activityId: userWidget.id })).activity!.revision;
    const rawStore = JSON.parse(localStorage.getItem('capgo-widget-kit-preview-store-v2')!) as {
      activities: Record<string, { definition: Record<string, unknown> }>;
    };
    const origDef = rawStore.activities[userWidget.id].definition;
    const reversedDef: Record<string, unknown> = {};
    for (const k of Object.keys(origDef).reverse()) {
      reversedDef[k] = origDef[k];
    }
    rawStore.activities[userWidget.id].definition = reversedDef;
    localStorage.setItem('capgo-widget-kit-preview-store-v2', JSON.stringify(rawStore));
    await customWidgetStore.syncAll();
    const afterSyncRev = (await CapgoWidgetKit.getTemplateActivity({ activityId: userWidget.id })).activity!.revision;
    expect(afterSyncRev).toBe(beforeSyncRev);

    // 4) Tool recovers cleanly after its default app-<id> widget is unlinked
    const unlinkCtx = makeAppCtx('unlinkApp', 'Unlink Tool');
    await cap('widget.set').run({
      name: 'First',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect width="170" height="170"/></svg>',
      state: {},
    }, unlinkCtx);
    await customWidgetStore.unlinkApp('unlinkApp');
    expect(await cap('widget.get').run({}, unlinkCtx)).toBeNull();
    const recreated = (await cap('widget.set').run({
      name: 'Replacement',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect width="170" height="170"/></svg>',
      state: {},
    }, unlinkCtx)) as { id: string };
    expect(recreated.id).toBe('app-unlinkApp-2');

    // 5) parseSvgViewBox extracts nonzero minX/minY origin
    expect(parseSvgViewBox('<svg xmlns="http://www.w3.org/2000/svg" viewBox="100 100 170 170"/>', 360, 170)).toEqual({
      minX: 100,
      minY: 100,
      width: 170,
      height: 170,
    });

    // 6) AppBridge stops consuming pending widget events once unsubscribed
    expect(runtimeSource()).toContain('unsubscribe');
    await cap('widget.set').run({
      name: 'Event Widget',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="16" y="60">{{state.n}}</text></svg>',
      hotspots: [{ id: 'tap', actionId: 'inc', x: 0, y: 0, width: 170, height: 170, label: 'Tap', role: 'button' }],
      actions: [{ id: 'inc', patches: [{ op: 'increment', path: 'n', amount: 1 }] }],
      state: { n: 0 },
    }, unlinkCtx);

    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    const messageHandlers = new Set<(e: { source: unknown; data: unknown }) => void>();
    (globalThis as unknown as { window: unknown }).window = {
      addEventListener: (ev: string, fn: (e: { source: unknown; data: unknown }) => void) => {
        if (ev === 'message') messageHandlers.add(fn);
      },
      removeEventListener: (ev: string, fn: (e: { source: unknown; data: unknown }) => void) => {
        if (ev === 'message') messageHandlers.delete(fn);
      },
    };
    const posted: Array<{ __mapp?: string; name?: string; payload?: unknown }> = [];
    const sendToBridge = (data: unknown) => {
      for (const fn of messageHandlers) fn({ source: fakeContentWindow, data });
    };
    const fakeContentWindow = {
      postMessage: (msg: { __mapp?: string; name?: string; payload?: { eventId?: string } }) => {
        posted.push(msg);
        if (msg.__mapp === 'event' && msg.name === 'widget.action' && msg.payload?.eventId) {
          sendToBridge({ __mapp: 'event-ack', name: 'widget.action', eventId: msg.payload.eventId, handled: true });
        }
      },
    };
    const fakeFrame = { contentWindow: fakeContentWindow } as unknown as HTMLIFrameElement;
    const bridge = new AppBridge(fakeFrame, unlinkCtx.app, {
      requestSecret: async () => ({ saved: false }),
      goHome: () => undefined,
      openEditor: () => undefined,
      openSwitcher: () => undefined,
    });

    try {
      sendToBridge({ __mapp: 'subscribe', name: 'widget.action' });
      sendToBridge({ __mapp: 'unsubscribe', name: 'widget.action' });
      await CapgoWidgetKit.performTemplateAction({ activityId: recreated.id, actionId: 'inc', sourceId: 'tap' });
      await bridge.flushWidgetEvents();
      expect(posted.filter((m) => m.name === 'widget.action')).toHaveLength(0);
      expect(await customWidgetStore.listPendingEvents([recreated.id])).toHaveLength(1);

      sendToBridge({ __mapp: 'subscribe', name: 'widget.action' });
      await bridge.flushWidgetEvents();
      expect(posted.filter((m) => m.name === 'widget.action')).toHaveLength(1);
      expect(await customWidgetStore.listPendingEvents([recreated.id])).toHaveLength(0);
    } finally {
      bridge.dispose();
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window?: unknown }).window = prevWindow;
    }
  });

  const createMemoryFs = () => {
    const files = new Map<string, string>();
    return {
      files,
      fs: {
        readdir: async ({ path }: { path: string }) => {
          const prefix = `${path}/`;
          const dirs = new Set<string>();
          for (const key of files.keys()) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length).split('/')[0];
            if (rest) dirs.add(rest);
          }
          return {
            files: [...dirs].map((name) => ({ name, type: 'directory' as const, size: 0, mtime: 0, uri: `file://${prefix}${name}` })),
          };
        },
        readFile: async ({ path }: { path: string }) => {
          const data = files.get(path);
          if (data === undefined) throw Object.assign(new Error('File does not exist'), { code: 'ENOENT' });
          return { data };
        },
        writeFile: async ({ path, data }: { path: string; data: string | Blob }) => {
          files.set(path, typeof data === 'string' ? data : await data.text());
          return { uri: `file://${path}` };
        },
        rmdir: async ({ path }: { path: string }) => {
          const prefix = `${path}/`;
          for (const key of [...files.keys()]) {
            if (key === path || key.startsWith(prefix)) files.delete(key);
          }
        },
      },
    };
  };

  const createSpyKit = () => {
    const counts = { startCalls: 0, updateCalls: 0 };
    const kit: WidgetKitAdapter = {
      getTemplateActivity: (opts) => CapgoWidgetKit.getTemplateActivity(opts),
      listTemplateActivities: () => CapgoWidgetKit.listTemplateActivities(),
      startTemplateWidget: async (opts) => {
        counts.startCalls += 1;
        return CapgoWidgetKit.startTemplateWidget(opts);
      },
      updateTemplateActivity: async (opts) => {
        counts.updateCalls += 1;
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
      endTemplateActivity: (opts) => CapgoWidgetKit.endTemplateActivity(opts),
      performTemplateAction: (opts) => CapgoWidgetKit.performTemplateAction(opts),
      listTemplateEvents: (opts) => CapgoWidgetKit.listTemplateEvents(opts),
      acknowledgeTemplateEvents: (opts) => CapgoWidgetKit.acknowledgeTemplateEvents(opts),
      reloadWidgets: (opts) => CapgoWidgetKit.reloadWidgets(opts),
    };
    return { counts, kit };
  };

  test('startup syncAll skips updateTemplateActivity on active widgets, delete propagates transient unavailability, and setState recovers from interleaved actions', async () => {
    // 1) syncAll skips updateTemplateActivity for active native activities even when openUrl differs,
    //    and initializes missing native activities via startTemplateWidget.
    const { counts, kit: syncKit } = createSpyKit();
    const memFs1 = createMemoryFs();
    const syncStoreA = new CustomWidgetStore(memFs1.fs, syncKit);
    await syncStoreA.create({
      id: 'sync-active',
      name: 'Active One',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
    });
    await syncStoreA.create({
      id: 'sync-missing',
      name: 'Missing One',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
    });

    const rawStore = JSON.parse(localStorage.getItem('capgo-widget-kit-preview-store-v2')!) as {
      activities: Record<string, { openUrl?: string }>;
    };
    rawStore.activities['sync-active'].openUrl = 'mapp://widget?id=stale-url';
    delete rawStore.activities['sync-missing'];
    localStorage.setItem('capgo-widget-kit-preview-store-v2', JSON.stringify(rawStore));

    counts.updateCalls = 0;
    counts.startCalls = 0;
    const syncStoreB = new CustomWidgetStore(memFs1.fs, syncKit);
    await syncStoreB.syncAll();
    expect(counts.updateCalls).toBe(0);
    expect(counts.startCalls).toBe(1);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'sync-missing' })).activity?.status).toBe('active');

    // 2) Transient "Filesystem unavailable" error in deleteWidgetDir propagates without switching
    //    into fallback storage, allowing a clean filesystem retry once storage recovers.
    const memFs2 = createMemoryFs();
    let failRmdir = true;
    let rmdirAttempts = 0;
    const retryFs = {
      ...memFs2.fs,
      rmdir: async (opts: { path: string }) => {
        rmdirAttempts += 1;
        if (failRmdir) throw new Error('IndexedDB unavailable');
        await memFs2.fs.rmdir(opts);
      },
    };
    const retryStore = new CustomWidgetStore(retryFs, CapgoWidgetKit);
    await retryStore.create({
      id: 'retry-del',
      name: 'Retry Delete',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    await expect(retryStore.delete('retry-del')).rejects.toThrow('IndexedDB unavailable');
    expect(retryStore.get('retry-del')).toBeDefined();
    expect(memFs2.files.has('mapp/widgets/retry-del/widget.json')).toBe(true);

    failRmdir = false;
    await retryStore.delete('retry-del');
    expect(rmdirAttempts).toBe(2);
    expect(retryStore.get('retry-del')).toBeUndefined();
    expect(memFs2.files.has('mapp/widgets/retry-del/widget.json')).toBe(false);

    // 3) Interleaved Home Screen action between setState read and updateTemplateActivity write is recovered.
    const memFs3 = createMemoryFs();
    let injectInterleavedAction = false;
    let updateAttempts = 0;
    const racingKit: WidgetKitAdapter = {
      ...syncKit,
      updateTemplateActivity: async (opts) => {
        updateAttempts += 1;
        if (injectInterleavedAction) {
          injectInterleavedAction = false;
          await CapgoWidgetKit.performTemplateAction({
            activityId: opts.activityId,
            actionId: 'add-cup',
            sourceId: 'add-cup',
          });
        }
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const raceStore = new CustomWidgetStore(memFs3.fs, racingKit);
    await raceStore.create({
      id: 'water-race',
      name: 'Water Race',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 3, goal: 8 },
    });

    injectInterleavedAction = true;
    updateAttempts = 0;
    const merged = await raceStore.setState('water-race', { goal: 10 }, true);
    expect(updateAttempts).toBe(2);
    expect(merged.state.cups).toBe(4);
    expect(merged.state.goal).toBe(10);
    const nativeAfter = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'water-race' })).activity;
    expect(nativeAfter?.state.cups).toBe(4);
    expect(nativeAfter?.state.goal).toBe(10);
  });

  test('guards syncedActiveId across failed syncAll, repairs stale flags on healthy syncAll, ignores stale events if initial list fails, and serializes concurrent setState calls', async () => {
    // 1) If native repair fails during syncAll, syncedActiveId stays unset so setActive repairs it;
    //    when native is healthy, syncAll repairs the stale false default flag automatically.
    const memFs1 = createMemoryFs();
    let failNativeRepair = false;
    const baseSpy1 = createSpyKit();
    const activeSpyKit: WidgetKitAdapter = {
      ...baseSpy1.kit,
      updateTemplateActivity: async (opts) => {
        if (failNativeRepair) throw new Error('transient repair error');
        return baseSpy1.kit.updateTemplateActivity(opts);
      },
    };
    const storeA = new CustomWidgetStore(memFs1.fs, activeSpyKit);
    await storeA.create({
      id: 'stale-default',
      name: 'Stale Default',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: true,
    });

    const rawStore = JSON.parse(localStorage.getItem('capgo-widget-kit-preview-store-v2')!) as {
      activities: Record<string, { definition: { metadata?: Record<string, unknown> } }>;
    };
    rawStore.activities['stale-default'].definition.metadata = {
      ...rawStore.activities['stale-default'].definition.metadata,
      isDefault: false,
    };
    localStorage.setItem('capgo-widget-kit-preview-store-v2', JSON.stringify(rawStore));

    baseSpy1.counts.updateCalls = 0;
    failNativeRepair = true;
    const storeB = new CustomWidgetStore(memFs1.fs, activeSpyKit);
    await storeB.syncAll();
    expect(baseSpy1.counts.updateCalls).toBe(0);

    failNativeRepair = false;
    await storeB.setActive('stale-default');
    expect(baseSpy1.counts.updateCalls).toBe(1);
    const repaired = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'stale-default' })).activity;
    expect(repaired?.definition.metadata?.isDefault).toBe(true);

    // Next healthy syncAll with matching flags skips updateTemplateActivity completely
    baseSpy1.counts.updateCalls = 0;
    await storeB.syncAll();
    expect(baseSpy1.counts.updateCalls).toBe(0);

    // 2) Initial listTemplateEvents failure disables event replay so historical events are not re-applied on non-action revision jump.
    const memFs2 = createMemoryFs();
    let failInitialEventList = false;
    let injectNonActionBump = false;
    let nonActionUpdateAttempts = 0;
    const nonActionKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      listTemplateEvents: async (opts) => {
        if (failInitialEventList) {
          failInitialEventList = false;
          throw new Error('transient event query error');
        }
        return CapgoWidgetKit.listTemplateEvents(opts);
      },
      updateTemplateActivity: async (opts) => {
        nonActionUpdateAttempts += 1;
        if (injectNonActionBump) {
          injectNonActionBump = false;
          await CapgoWidgetKit.updateTemplateActivity({
            activityId: opts.activityId,
            state: { cups: 5, goal: 8 },
          });
        }
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const staleGuardStore = new CustomWidgetStore(memFs2.fs, nonActionKit);
    await staleGuardStore.create({
      id: 'fail-list-w',
      name: 'Fail List Guard',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    const actionRes = await CapgoWidgetKit.performTemplateAction({
      activityId: 'fail-list-w',
      actionId: 'add-cup',
      sourceId: 'add-cup',
    });
    await CapgoWidgetKit.acknowledgeTemplateEvents({ eventIds: [actionRes.event.eventId] });
    await staleGuardStore.setState('fail-list-w', { cups: 5 }, true);

    failInitialEventList = true;
    injectNonActionBump = true;
    nonActionUpdateAttempts = 0;
    const afterNonAction = await staleGuardStore.setState('fail-list-w', { goal: 12 }, true);
    expect(nonActionUpdateAttempts).toBe(1);
    expect(afterNonAction.state.cups).toBe(5);
    expect(afterNonAction.state.goal).toBe(12);

    // 3) Overlapping concurrent setState(merge=true) calls on the same widget serialize per widget id.
    const memFs3 = createMemoryFs();
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 12));
    const delayedKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      getTemplateActivity: async (opts) => {
        await delay();
        return CapgoWidgetKit.getTemplateActivity(opts);
      },
      updateTemplateActivity: async (opts) => {
        await delay();
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const concurrentStore = new CustomWidgetStore(memFs3.fs, delayedKit);
    await concurrentStore.create({
      id: 'concurrent-w',
      name: 'Concurrent State',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { a: 0, b: 0 },
    });

    await Promise.all([
      concurrentStore.setState('concurrent-w', { a: 1 }, true),
      concurrentStore.setState('concurrent-w', { b: 1 }, true),
    ]);
    expect(concurrentStore.require('concurrent-w').state).toEqual({ a: 1, b: 1 });
    const nativeConcurrent = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'concurrent-w' })).activity;
    expect(nativeConcurrent?.state).toEqual({ a: 1, b: 1 });
  });

  test('serializes concurrent upsert and setActive+setState, recovers zero-gap action overwrites, and logs when replay is disabled', async () => {
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 12));
    const memFs = createMemoryFs();
    let triggerZeroGapOverwrite = false;
    let zeroGapCalls = 0;
    let failInitialEvents = false;
    let triggerRevJump = false;

    const testKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      listTemplateEvents: async (opts) => {
        if (failInitialEvents) {
          failInitialEvents = false;
          throw new Error('events temporarily unavailable');
        }
        return CapgoWidgetKit.listTemplateEvents(opts);
      },
      getTemplateActivity: async (opts) => {
        await delay();
        return CapgoWidgetKit.getTemplateActivity(opts);
      },
      updateTemplateActivity: async (opts) => {
        await delay();
        if (triggerZeroGapOverwrite) {
          triggerZeroGapOverwrite = false;
          zeroGapCalls += 1;
          const prevRev = (await CapgoWidgetKit.getTemplateActivity({ activityId: opts.activityId })).activity!.revision;
          await CapgoWidgetKit.performTemplateAction({
            activityId: opts.activityId,
            actionId: 'add-cup',
            sourceId: 'add-cup',
          });
          // Simulate non-atomic native overwrite returning prevRev + 1 despite the concurrent action event.
          const rawStore = JSON.parse(localStorage.getItem('capgo-widget-kit-preview-store-v2')!) as {
            activities: Record<string, { revision: number }>;
          };
          rawStore.activities[opts.activityId].revision = prevRev;
          localStorage.setItem('capgo-widget-kit-preview-store-v2', JSON.stringify(rawStore));
          return CapgoWidgetKit.updateTemplateActivity(opts);
        }
        if (triggerRevJump) {
          triggerRevJump = false;
          await CapgoWidgetKit.updateTemplateActivity({
            activityId: opts.activityId,
            state: { cups: 7, goal: 8 },
          });
        }
        zeroGapCalls += opts.activityId === 'zero-gap' ? 1 : 0;
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };

    const store = new CustomWidgetStore(memFs.fs, testKit);

    // 1) Overlapping concurrent upserts for the same new id create only once and keep both patches.
    await Promise.all([
      store.upsert('same-new', {
        name: 'First',
        size: 'small',
        definition: STARTER_WIDGETS[0].definition,
        state: { n: 1 },
      }),
      store.upsert('same-new', {
        name: 'Second',
        size: 'small',
        definition: STARTER_WIDGETS[0].definition,
      }),
    ]);
    expect(store.list().filter((w) => w.id === 'same-new')).toHaveLength(1);
    expect(store.require('same-new').name).toBe('Second');
    expect(store.require('same-new').state.n).toBe(1);

    // 2) Overlapping setActive and setState on the same widget keep the latest state both locally and natively.
    await store.create({
      id: 'first-active',
      name: 'First Active',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: true,
    });
    await store.create({
      id: 'overlap-active',
      name: 'Overlap Active',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: false,
    });
    await Promise.all([
      store.setActive('overlap-active'),
      store.setState('overlap-active', { goal: 10 }, true),
    ]);
    expect(store.require('overlap-active').state).toEqual({ cups: 1, goal: 10 });
    const nativeOverlap = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'overlap-active' })).activity;
    expect(nativeOverlap?.state).toEqual({ cups: 1, goal: 10 });
    expect(nativeOverlap?.definition.metadata?.isDefault).toBe(true);

    // 3) Zero-revision-gap overwrite still recovers concurrent Home Screen action events.
    await store.create({
      id: 'zero-gap',
      name: 'Zero Gap',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 3, goal: 8 },
    });
    triggerZeroGapOverwrite = true;
    zeroGapCalls = 0;
    const recoveredZeroGap = await store.setState('zero-gap', { goal: 10 }, true);
    expect(zeroGapCalls).toBe(2);
    expect(recoveredZeroGap.state).toEqual({ cups: 4, goal: 10 });
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'zero-gap' })).activity?.state).toEqual({
      cups: 4,
      goal: 10,
    });

    // 4) When initial listTemplateEvents fails and revision jumps, a warning is logged.
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      failInitialEvents = true;
      triggerRevJump = true;
      await store.setState('zero-gap', { goal: 12 }, true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('action replay is disabled');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('serializes store-wide active switches, tolerates secondary demote failures, and adopts post-write native actions without retry', async () => {
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 12));
    const memFs = createMemoryFs();
    let failDemoteWrite = false;
    let injectPostWriteAction = false;
    let postWriteUpdateCount = 0;

    const fsWithHook = {
      ...memFs.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failDemoteWrite && opts.path === 'mapp/widgets/a/widget.json') {
          throw new Error('demote disk error');
        }
        return memFs.fs.writeFile(opts);
      },
    };

    const kit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      getTemplateActivity: async (opts) => {
        await delay();
        return CapgoWidgetKit.getTemplateActivity(opts);
      },
      updateTemplateActivity: async (opts) => {
        await delay();
        if (opts.activityId === 'post-write-w') {
          postWriteUpdateCount += 1;
        }
        const res = await CapgoWidgetKit.updateTemplateActivity(opts);
        if (injectPostWriteAction && opts.activityId === 'post-write-w') {
          injectPostWriteAction = false;
          await CapgoWidgetKit.performTemplateAction({
            activityId: opts.activityId,
            actionId: 'add-cup',
            sourceId: 'add-cup',
          });
        }
        return res;
      },
    };

    const store = new CustomWidgetStore(fsWithHook, kit);

    // 1) Overlapping setActive('b') and setActive('c') leave only 'c' marked isDefault natively.
    await store.create({
      id: 'a',
      name: 'Widget A',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: true,
    });
    await store.create({
      id: 'b',
      name: 'Widget B',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: false,
    });
    await store.create({
      id: 'c',
      name: 'Widget C',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: false,
    });

    await Promise.all([store.setActive('b'), store.setActive('c')]);
    expect(store.getActiveId()).toBe('c');
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'a' })).activity?.definition.metadata?.isDefault).toBe(false);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'b' })).activity?.definition.metadata?.isDefault).toBe(false);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'c' })).activity?.definition.metadata?.isDefault).toBe(true);

    // 2) Secondary demotion write error is non-fatal: resolves active widget, emits change, and warns.
    await store.setActive('a');
    let changeEvents = 0;
    const unsub = store.onChange(() => { changeEvents += 1; });
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      failDemoteWrite = true;
      const switched = await store.setActive('b');
      expect(switched.id).toBe('b');
      expect(store.getActiveId()).toBe('b');
      expect(changeEvents).toBe(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('Failed to sync default flag');
    } finally {
      failDemoteWrite = false;
      warnSpy.mockRestore();
      unsub();
    }

    // 3) Post-write Home Screen action adopts newer native state directly in 1 updateTemplateActivity call with 0 warnings.
    await store.create({
      id: 'post-write-w',
      name: 'Post Write',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 3, goal: 8 },
      activate: false,
    });
    const postWriteWarnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      injectPostWriteAction = true;
      postWriteUpdateCount = 0;
      const updated = await store.setState('post-write-w', { goal: 10 }, true);
      expect(postWriteUpdateCount).toBe(1);
      expect(postWriteWarnSpy).toHaveBeenCalledTimes(0);
      expect(updated.state).toEqual({ cups: 4, goal: 10 });
      expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'post-write-w' })).activity?.state).toEqual({
        cups: 4,
        goal: 10,
      });
    } finally {
      postWriteWarnSpy.mockRestore();
    }
  });

  test('tracks failed native demotions across retry and restart, and serializes reconcileFromNative behind mutations', async () => {
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 12));
    const memFs = createMemoryFs();
    let failNativeDemoteForA = false;
    let updateCalls = 0;
    const callLog: string[] = [];

    const kit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      listTemplateActivities: async () => {
        callLog.push('listActivities');
        return CapgoWidgetKit.listTemplateActivities();
      },
      getTemplateActivity: async (opts) => {
        await delay();
        return CapgoWidgetKit.getTemplateActivity(opts);
      },
      updateTemplateActivity: async (opts) => {
        callLog.push(`update-start:${opts.activityId}`);
        updateCalls += 1;
        await delay();
        if (failNativeDemoteForA && opts.activityId === 'a') {
          callLog.push(`update-fail:${opts.activityId}`);
          throw new Error('native demote failed');
        }
        const res = await CapgoWidgetKit.updateTemplateActivity(opts);
        callLog.push(`update-end:${opts.activityId}`);
        return res;
      },
    };

    const store = new CustomWidgetStore(memFs.fs, kit);
    await store.create({
      id: 'a',
      name: 'Widget A',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: true,
    });
    await store.create({
      id: 'b',
      name: 'Widget B',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: false,
    });

    // 1) Failed native demotion on 'a' warns, keeps 'b' active, and repairs on retry.
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      failNativeDemoteForA = true;
      const switched = await store.setActive('b');
      expect(switched.id).toBe('b');
      expect(store.getActiveId()).toBe('b');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('Native sync default flag (false) failed for widget "a"');
      expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'a' })).activity?.definition.metadata?.isDefault).toBe(true);
      expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'b' })).activity?.definition.metadata?.isDefault).toBe(true);

      failNativeDemoteForA = false;
      await store.setActive('b');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'a' })).activity?.definition.metadata?.isDefault).toBe(false);
      expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'b' })).activity?.definition.metadata?.isDefault).toBe(true);
    } finally {
      failNativeDemoteForA = false;
      warnSpy.mockRestore();
    }

    // 2) Simulated restart when both 'a' and 'b' are marked isDefault natively while 'b' is active:
    //    healthy syncAll flushes stale demotion on 'a', and a subsequent healthy sync performs 0 updates.
    const rawStore = JSON.parse(localStorage.getItem('capgo-widget-kit-preview-store-v2')!) as {
      activities: Record<string, { definition: { metadata?: Record<string, unknown> } }>;
    };
    rawStore.activities.a.definition.metadata = { ...rawStore.activities.a.definition.metadata, isDefault: true };
    localStorage.setItem('capgo-widget-kit-preview-store-v2', JSON.stringify(rawStore));

    updateCalls = 0;
    const restartedStore = new CustomWidgetStore(memFs.fs, kit);
    await restartedStore.syncAll();
    expect(updateCalls).toBe(1);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'a' })).activity?.definition.metadata?.isDefault).toBe(false);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'b' })).activity?.definition.metadata?.isDefault).toBe(true);

    updateCalls = 0;
    await restartedStore.syncAll();
    expect(updateCalls).toBe(0);

    // 3) Public reconcileFromNative serializes behind an in-flight setState mutation.
    callLog.length = 0;
    await Promise.all([
      restartedStore.setState('b', { goal: 12 }, true),
      restartedStore.reconcileFromNative(),
    ]);
    const updateEndIdx = callLog.indexOf('update-end:b');
    const reconcileListIdx = callLog.indexOf('listActivities');
    expect(updateEndIdx).toBeGreaterThanOrEqual(0);
    expect(reconcileListIdx).toBeGreaterThan(updateEndIdx);
    expect(restartedStore.require('b').state).toEqual({ cups: 1, goal: 12 });
  });

  test('validates viewBox and state roots, preserves empty default for restricted drafts, receipts mid-batch unsubscribe, and recovers durable native state', async () => {
    // 1) parseSvgViewBox and ensureSvgRoot ignore data-viewBox and reject partial/non-finite tokens
    const withDataAttr = '<svg data-viewBox="100 100 170 170"><rect width="170" height="170"/></svg>';
    expect(ensureSvgRoot(withDataAttr, 170, 170)).toContain('viewBox="0 0 170 170"');
    const mixedAttrs = '<svg viewBox="0 0 170 170" data-viewBox="100 100 170 170"><rect width="170" height="170"/></svg>';
    expect(parseSvgViewBox(mixedAttrs, 360, 170)).toEqual({ minX: 0, minY: 0, width: 170, height: 170 });
    expect(parseSvgViewBox('<svg viewBox="0 0 x 100 200"/>', 170, 170)).toEqual({ minX: 0, minY: 0, width: 170, height: 170 });

    // 2) widget.set, widget.setState, create_widget, and update_widget reject null/array/scalar state roots while keeping {} valid
    const capCtx = {
      app: {
        id: 'stateApp',
        name: 'State App',
        emoji: '🧪',
        color: '#0a84ff',
        description: '',
        createdAt: 1,
        updatedAt: 1,
        version: 1,
      },
      native: true,
      emit: () => undefined,
      onDispose: () => undefined,
      host: {
        goHome: () => undefined,
        openEditor: () => undefined,
        requestSecret: async () => ({ saved: false }),
      },
    };
    const setCap = widgetCapGroup.capabilities.find((c) => c.name === 'widget.set')!;
    const setStateCap = widgetCapGroup.capabilities.find((c) => c.name === 'widget.setState')!;
    const validSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="10" y="40">ok</text></svg>';

    for (const bad of [null, [1, 2], 'bad', 42]) {
      await expect(setCap.run({ name: 'Bad', size: 'small', svg: validSvg, state: bad }, capCtx)).rejects.toThrow('plain JSON object');
    }
    await setCap.run({ name: 'Good', size: 'small', svg: validSvg, state: { count: 4 } }, capCtx);
    for (const bad of [null, undefined, [1], 'str', 1]) {
      await expect(setStateCap.run({ state: bad, opts: { merge: false } }, capCtx)).rejects.toThrow('plain JSON object');
    }
    const emptyReset = (await setStateCap.run({ state: {}, opts: { merge: false } }, capCtx)) as { state: Record<string, unknown> };
    expect(emptyReset.state).toEqual({});

    for (const badJson of ['null', '[1,2]', '"str"', '123']) {
      await expect(runTool('create_widget', {
        name: 'Bad AI',
        size: 'small',
        svg: validSvg,
        state_json: badJson,
      }, { openApp: async () => undefined, settle: async () => undefined })).rejects.toThrow('JSON object');
    }
    const createdTool = JSON.parse(await runTool('create_widget', {
      name: 'Empty State AI',
      size: 'small',
      svg: validSvg,
      state_json: '{}',
    }, { openApp: async () => undefined, settle: async () => undefined })) as { id: string };
    await expect(runTool('update_widget', {
      id: createdTool.id,
      state_json: 'null',
    }, { openApp: async () => undefined, settle: async () => undefined })).rejects.toThrow('JSON object');

    // 3) Restricted link create_widget on empty store leaves getActiveId() null and isDefault false across update_widget & reload
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
    const restrictedCtx = {
      openApp: async () => undefined,
      openWidget: async () => undefined,
      settle: async () => undefined,
      restricted: { createdIds: new Set<string>(), createdWidgetIds: new Set<string>() },
    };
    const draftCreated = JSON.parse(await runTool('create_widget', {
      name: 'Draft Link Widget',
      size: 'small',
      svg: validSvg,
      state_json: '{"v":1}',
    }, restrictedCtx)) as { id: string };
    expect(customWidgetStore.getActiveId()).toBeNull();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: draftCreated.id })).activity?.definition.metadata?.isDefault).toBe(false);

    await runTool('update_widget', {
      id: draftCreated.id,
      name: 'Draft Link Updated',
    }, restrictedCtx);
    expect(customWidgetStore.getActiveId()).toBeNull();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: draftCreated.id })).activity?.definition.metadata?.isDefault).toBe(false);

    const reloadedLinkStore = new CustomWidgetStore({
      readdir: async () => { throw new Error('IndexedDB unavailable'); },
      readFile: async () => ({ data: '' }),
      writeFile: async () => ({ uri: 'file://unused' }),
      rmdir: async () => undefined,
    });
    await reloadedLinkStore.load();
    expect(reloadedLinkStore.getActiveId()).toBeNull();

    // 4) AppBridge.flushWidgetEvents stops on mid-batch unsubscribe and preserves unreceived events
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
    await setCap.run({
      name: 'Batch App Widget',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="10" y="40">{{state.n}}</text></svg>',
      hotspots: [{ id: 'tap', actionId: 'inc', x: 0, y: 0, width: 170, height: 170, label: 'Inc', role: 'button' }],
      actions: [{ id: 'inc', patches: [{ op: 'increment', path: 'n', amount: 1 }] }],
      state: { n: 0 },
    }, capCtx);
    const batchWidgetId = resolveAppWidgetId(capCtx);
    await CapgoWidgetKit.performTemplateAction({ activityId: batchWidgetId, actionId: 'inc', sourceId: 'tap' });
    await CapgoWidgetKit.performTemplateAction({ activityId: batchWidgetId, actionId: 'inc', sourceId: 'tap' });

    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    const messageHandlers = new Set<(e: { source: unknown; data: unknown }) => void>();
    (globalThis as unknown as { window: unknown }).window = {
      addEventListener: (ev: string, fn: (e: { source: unknown; data: unknown }) => void) => {
        if (ev === 'message') messageHandlers.add(fn);
      },
      removeEventListener: (ev: string, fn: (e: { source: unknown; data: unknown }) => void) => {
        if (ev === 'message') messageHandlers.delete(fn);
      },
    };
    let activeListener = true;
    const postedIds: string[] = [];
    const deliveredIds: string[] = [];
    const sendBridge = (data: unknown) => {
      for (const fn of messageHandlers) fn({ source: fakeWin, data });
    };
    const fakeWin = {
      postMessage: (msg: { __mapp?: string; name?: string; payload?: { eventId?: string } }) => {
        if (msg.__mapp === 'event' && msg.name === 'widget.action' && msg.payload?.eventId) {
          postedIds.push(msg.payload.eventId);
          if (!activeListener) {
            sendBridge({ __mapp: 'event-ack', name: 'widget.action', eventId: msg.payload.eventId, handled: false });
            return;
          }
          deliveredIds.push(msg.payload.eventId);
          activeListener = false;
          sendBridge({ __mapp: 'unsubscribe', name: 'widget.action' });
          sendBridge({ __mapp: 'event-ack', name: 'widget.action', eventId: msg.payload.eventId, handled: true });
        }
      },
    };
    const bridge = new AppBridge({ contentWindow: fakeWin } as unknown as HTMLIFrameElement, capCtx.app, {
      requestSecret: async () => ({ saved: false }),
      goHome: () => undefined,
      openEditor: () => undefined,
      openSwitcher: () => undefined,
    });
    try {
      sendBridge({ __mapp: 'subscribe', name: 'widget.action' });
      await bridge.flushWidgetEvents();
      expect(postedIds).toHaveLength(1);
      expect(deliveredIds).toHaveLength(1);
      const stillPending = await customWidgetStore.listPendingEvents([batchWidgetId]);
      expect(stillPending).toHaveLength(1);
      expect(stillPending[0].eventId).not.toBe(deliveredIds[0]);

      activeListener = true;
      sendBridge({ __mapp: 'subscribe', name: 'widget.action' });
      await bridge.flushWidgetEvents();
      expect(postedIds).toHaveLength(2);
      expect(deliveredIds).toHaveLength(2);
      expect(await customWidgetStore.listPendingEvents([batchWidgetId])).toHaveLength(0);
    } finally {
      bridge.dispose();
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window?: unknown }).window = prevWindow;
    }

    // 5) Disk ownership across transient writes, updateUnlocked rollback, pendingNativeUpdates, pendingNativeDeletes, syncAll emit, and bounded re-list
    localStorage.clear();
    const memFs = createMemoryFs();
    let failWrite = false;
    let failUpdateCall = false;
    let failEndCall = false;
    let emitOnChangeCount = 0;
    let delayedEventAvailable = false;
    let delayListCount = 0;
    let simulateDelayedGap = false;

    const durableFs = {
      ...memFs.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failWrite) throw new Error('IndexedDB unavailable');
        return memFs.fs.writeFile(opts);
      },
    };
    const baseSpy = createSpyKit();
    const durableKit: WidgetKitAdapter = {
      ...baseSpy.kit,
      updateTemplateActivity: async (opts) => {
        if (failUpdateCall) throw new Error('native update offline');
        if (simulateDelayedGap && opts.activityId === 'gap-w') {
          simulateDelayedGap = false;
          const res = await CapgoWidgetKit.updateTemplateActivity(opts);
          // Bump native revision without immediately emitting event in store.events; reveal it on 2nd re-list.
          const raw = JSON.parse(localStorage.getItem('capgo-widget-kit-preview-store-v2')!) as {
            activities: Record<string, { revision: number }>;
          };
          raw.activities['gap-w'].revision = res.activity!.revision + 1;
          localStorage.setItem('capgo-widget-kit-preview-store-v2', JSON.stringify(raw));
          res.activity!.revision = raw.activities['gap-w'].revision;
          return res;
        }
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
      endTemplateActivity: async (opts) => {
        if (failEndCall) throw new Error('native delete offline');
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
      listTemplateEvents: async (opts) => {
        if (opts?.activityId === 'gap-w' && delayedEventAvailable) {
          delayListCount += 1;
          if (delayListCount === 3) {
            delayedEventAvailable = false;
            await CapgoWidgetKit.performTemplateAction({ activityId: 'gap-w', actionId: 'add-cup', sourceId: 'add-cup' });
          }
        }
        return CapgoWidgetKit.listTemplateEvents(opts);
      },
    };

    const durableStore = new CustomWidgetStore(durableFs, durableKit);
    const unsubDurable = durableStore.onChange(() => { emitOnChangeCount += 1; });
    await durableStore.create({
      id: 'disk-w',
      name: 'Disk Own',
      size: 'small',
      appId: 'app-to-unlink',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: true,
    });

    // Transient write failure propagates & rolls back updateUnlocked (preserves appId for unlinkApp retry)
    failWrite = true;
    await expect(durableStore.unlinkApp('app-to-unlink')).rejects.toThrow('IndexedDB unavailable');
    expect(durableStore.require('disk-w').appId).toBe('app-to-unlink');

    // Recovery succeeds and deletes from disk (even after prior transient error)
    failWrite = false;
    failUpdateCall = true;
    await durableStore.unlinkApp('app-to-unlink');
    expect(durableStore.require('disk-w').appId).toBeUndefined();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'disk-w' })).activity?.definition.metadata?.appId).toBe('app-to-unlink');

    // Recover failed native unlink during syncAll
    failUpdateCall = false;
    const syncedRestart = new CustomWidgetStore(durableFs, durableKit);
    await syncedRestart.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'disk-w' })).activity?.definition.metadata?.appId).toBeNull();

    // Pending native delete persists across restart when endTemplateActivity fails, and cleans up on syncAll
    await syncedRestart.create({
      id: 'del-persist',
      name: 'Delete Persist',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    failEndCall = true;
    await syncedRestart.delete('del-persist');
    expect(memFs.files.has('mapp/widgets/del-persist/widget.json')).toBe(false);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'del-persist' })).activity?.status).toBe('active');
    failEndCall = false;
    const syncedRestart2 = new CustomWidgetStore(durableFs, durableKit);
    await syncedRestart2.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'del-persist' })).activity?.status).toBe('ended');

    // Pending demotion is recorded before writeWidgetFile so setActive retry completes even after writeFile fails
    await durableStore.create({
      id: 'disk-w2',
      name: 'Disk Two',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: false,
    });
    failWrite = true;
    await expect(durableStore.setActive('disk-w2')).rejects.toThrow('IndexedDB unavailable');
    failWrite = false;
    await durableStore.setActive('disk-w2');
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'disk-w' })).activity?.definition.metadata?.isDefault).toBe(false);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'disk-w2' })).activity?.definition.metadata?.isDefault).toBe(true);

    // Quota error in saveFallbackMap propagates and rolls back deletion in memory
    unsubDurable();
    const fallbackStore = new CustomWidgetStore({
      readdir: async () => { throw new Error('IndexedDB unavailable'); },
      readFile: async () => ({ data: '' }),
      writeFile: async () => ({ uri: 'file://unused' }),
      rmdir: async () => undefined,
    });
    await fallbackStore.create({
      id: 'quota-w',
      name: 'Quota Widget',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    const setItemSpy = spyOn(localStorage, 'setItem').mockImplementation((key: string) => {
      if (key === 'forgr_custom_widgets_v1') throw new Error('QuotaExceededError');
    });
    try {
      await expect(fallbackStore.delete('quota-w')).rejects.toThrow('QuotaExceededError');
      expect(fallbackStore.get('quota-w')).toBeDefined();
    } finally {
      setItemSpy.mockRestore();
    }

    // syncAll emits onChange when per-widget scan (after initial list) adopts newer native state & bounded re-list recovers delayed event
    await durableStore.create({
      id: 'gap-w',
      name: 'Gap Widget',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 3, goal: 8 },
    });
    let injectMidSyncTap = true;
    const scanKit: WidgetKitAdapter = {
      ...durableKit,
      listTemplateActivities: async () => {
        const initialSnapshot = await CapgoWidgetKit.listTemplateActivities();
        if (injectMidSyncTap) {
          injectMidSyncTap = false;
          await CapgoWidgetKit.performTemplateAction({ activityId: 'gap-w', actionId: 'add-cup', sourceId: 'add-cup' });
        }
        return initialSnapshot;
      },
    };
    const scanStore = new CustomWidgetStore(durableFs, scanKit);
    await scanStore.load();
    let scanEmits = 0;
    const unsubScan = scanStore.onChange(() => { scanEmits += 1; });
    await scanStore.syncAll();
    expect(scanEmits).toBeGreaterThanOrEqual(1);
    expect(scanStore.require('gap-w').state.cups).toBe(4);
    unsubScan();

    delayedEventAvailable = true;
    delayListCount = 0;
    simulateDelayedGap = true;
    const gapRecovered = await durableStore.setState('gap-w', { goal: 12 }, true);
    expect(gapRecovered.state.cups).toBe(5);
    expect(gapRecovered.state.goal).toBe(12);
  });

  test('preserves pending state on metadata update, rolls back failed create/delete, guards unactivated template default, parses quoted SVG attrs, validates empty state args, and hashes hotspot payload', async () => {
    const validSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="10" y="40">ok</text></svg>';

    // 1) Metadata-only update preserves queued pending state after native recovery
    localStorage.clear();
    const memFs1 = createMemoryFs();
    let failNativeUpdate = false;
    const stateKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      updateTemplateActivity: async (opts) => {
        if (failNativeUpdate) throw new Error('native offline');
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const pendingStore = new CustomWidgetStore(memFs1.fs, stateKit);
    await pendingStore.create({
      id: 'pending-state-w',
      name: 'Initial Name',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: true,
    });
    failNativeUpdate = true;
    await pendingStore.setState('pending-state-w', { cups: 6 }, true);
    expect(pendingStore.require('pending-state-w').state.cups).toBe(6);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'pending-state-w' })).activity?.state.cups).toBe(0);

    failNativeUpdate = false;
    const renamed = await pendingStore.update('pending-state-w', { name: 'Recovered Name' });
    expect(renamed.name).toBe('Recovered Name');
    expect(renamed.state.cups).toBe(6);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'pending-state-w' })).activity?.state.cups).toBe(6);

    // 2) Initial writeFile failure in create() rolls back in-memory insertion & replacement
    let failCreateWrite = true;
    const createFs = {
      ...memFs1.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failCreateWrite) throw new Error('Disk full');
        return memFs1.fs.writeFile(opts);
      },
    };
    const rollbackStore = new CustomWidgetStore(createFs, CapgoWidgetKit);
    await expect(rollbackStore.create({
      id: 'fail-create-w',
      name: 'Fail Create',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    })).rejects.toThrow('Disk full');
    expect(rollbackStore.get('fail-create-w')).toBeUndefined();
    await rollbackStore.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'fail-create-w' })).activity).toBeNull();

    failCreateWrite = false;
    const retriedCreate = await rollbackStore.create({
      id: 'fail-create-w',
      name: 'Fail Create',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
    });
    expect(retriedCreate.state.cups).toBe(2);
    expect(rollbackStore.list().filter((w) => w.id === 'fail-create-w')).toHaveLength(1);

    failCreateWrite = true;
    await expect(rollbackStore.create({
      id: 'fail-create-w',
      name: 'Should Rollback Replacement',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 9, goal: 8 },
    })).rejects.toThrow('Disk full');
    expect(rollbackStore.require('fail-create-w').name).toBe('Fail Create');
    failCreateWrite = false;

    // 3) Unactivated template widget (activate:false + failed setActive) stays inactive until setActive succeeds
    localStorage.clear();
    const tplFs = createMemoryFs();
    let failActivate = true;
    const activateKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      updateTemplateActivity: async (opts) => {
        if (failActivate) throw new Error('activation unavailable');
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const tplStore = new CustomWidgetStore(tplFs.fs, activateKit);
    const createdTpl = await tplStore.create({
      id: 'tpl-unactivated',
      name: 'Starter Fail',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      origin: 'template',
      activate: false,
    });
    expect(tplStore.getActiveId()).toBeNull();
    await expect(tplStore.setActive(createdTpl.id)).rejects.toThrow('Could not activate');
    expect(tplStore.getActiveId()).toBeNull();

    const reloadedTplStore = new CustomWidgetStore(tplFs.fs, activateKit);
    await reloadedTplStore.load();
    expect(reloadedTplStore.getActiveId()).toBeNull();

    failActivate = false;
    await tplStore.setActive(createdTpl.id);
    expect(tplStore.getActiveId()).toBe(createdTpl.id);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: createdTpl.id })).activity?.definition.metadata?.isDefault).toBe(true);

    // Cleared ACTIVE_KEY recovers native default during syncAll()
    localStorage.removeItem('forgr_active_custom_widget_v1');
    const recoveredActiveStore = new CustomWidgetStore(tplFs.fs, activateKit);
    await recoveredActiveStore.syncAll();
    expect(recoveredActiveStore.getActiveId()).toBe(createdTpl.id);

    // 4) Quote-aware SVG root parsing ignores viewBox inside other attributes and quoted '>'
    const shadowedSvg = '<svg data-label=\' viewBox="100 100 170 170"\' viewBox="0 0 170 170"></svg>';
    expect(parseSvgViewBox(shadowedSvg, 360, 170)).toEqual({ minX: 0, minY: 0, width: 170, height: 170 });

    const fakeAttrWithGt = '<svg data-label=\' a>b viewBox="100 100 170 170"\'></svg>';
    expect(parseSvgViewBox(fakeAttrWithGt, 360, 170)).toEqual({ minX: 0, minY: 0, width: 360, height: 170 });
    const fixedRoot = ensureSvgRoot(fakeAttrWithGt, 360, 170);
    expect(fixedRoot).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(fixedRoot).toContain('viewBox="0 0 360 170"');
    expect(parseSvgViewBox(fixedRoot, 100, 100)).toEqual({ minX: 0, minY: 0, width: 360, height: 170 });

    // 5a) Disk-mode delete persists pending native cleanup to disk file even when localStorage fails
    localStorage.clear();
    const delFs = createMemoryFs();
    let failNativeEnd = true;
    const delKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      endTemplateActivity: async (opts) => {
        if (failNativeEnd) throw new Error('native delete offline');
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
    };
    const diskDelStore = new CustomWidgetStore(delFs.fs, delKit);
    await diskDelStore.create({
      id: 'disk-del-retry',
      name: 'Disk Delete Retry',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    const lsThrowPending = spyOn(localStorage, 'setItem').mockImplementation((key: string) => {
      if (key === 'forgr_pending_widget_deletes_v1') throw new Error('QuotaExceededError');
    });
    try {
      await diskDelStore.delete('disk-del-retry');
    } finally {
      lsThrowPending.mockRestore();
    }
    expect(diskDelStore.get('disk-del-retry')).toBeUndefined();
    expect(delFs.files.has('mapp/widgets-pending-deletes.json')).toBe(true);

    localStorage.removeItem('forgr_pending_widget_deletes_v1');
    failNativeEnd = false;
    const restartedDelStore = new CustomWidgetStore(delFs.fs, delKit);
    await restartedDelStore.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'disk-del-retry' })).activity?.status).toBe('ended');

    // 5b) Fallback-mode delete rejects & rolls back if pending delete persistence fails
    const fbDelStore = new CustomWidgetStore({
      readdir: async () => { throw new Error('IndexedDB unavailable'); },
      readFile: async () => ({ data: '' }),
      writeFile: async () => ({ uri: 'file://unused' }),
      rmdir: async () => undefined,
    }, delKit);
    await fbDelStore.create({
      id: 'fb-del-rollback',
      name: 'Fallback Delete Rollback',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 3, goal: 8 },
    });
    failNativeEnd = true;
    const lsThrowPending2 = spyOn(localStorage, 'setItem').mockImplementation((key: string) => {
      if (key === 'forgr_pending_widget_deletes_v1') throw new Error('QuotaExceededError');
    });
    try {
      await expect(fbDelStore.delete('fb-del-rollback')).rejects.toThrow('QuotaExceededError');
      expect(fbDelStore.get('fb-del-rollback')?.name).toBe('Fallback Delete Rollback');
      expect(localStorage.getItem('forgr_custom_widgets_v1')).toContain('fb-del-rollback');
    } finally {
      lsThrowPending2.mockRestore();
      failNativeEnd = false;
    }

    // 6) create_widget and update_widget reject null, empty string, and whitespace state args
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
    const emptyDefaultCreated = JSON.parse(await runTool('create_widget', {
      name: 'Omitted State',
      size: 'small',
      svg: validSvg,
    }, { openApp: async () => undefined, settle: async () => undefined })) as { id: string };
    expect(customWidgetStore.require(emptyDefaultCreated.id).state).toEqual({});

    for (const badArgs of [
      { state_json: null },
      { state: null },
      { state_json: '' },
      { state_json: '   ' },
    ]) {
      await expect(runTool('create_widget', {
        name: 'Reject State',
        size: 'small',
        svg: validSvg,
        ...badArgs,
      }, { openApp: async () => undefined, settle: async () => undefined })).rejects.toThrow('JSON object');

      await expect(runTool('update_widget', {
        id: emptyDefaultCreated.id,
        ...badArgs,
      }, { openApp: async () => undefined, settle: async () => undefined })).rejects.toThrow('JSON object');
    }

    // 7) widgetHotspotSignature reflects hotspot payload changes across timer frames
    const frameA = {
      surface: 'homeScreen' as const,
      activityId: 'sig-w',
      templateId: 'sig-tpl',
      status: 'active' as const,
      revision: 1,
      updatedAt: 1,
      width: 170,
      height: 170,
      svg: validSvg,
      hotspots: [{ id: 'tap', actionId: 'step', x: 0, y: 0, width: 170, height: 170, payload: { step: 1 } }],
    };
    const frameB = {
      surface: 'homeScreen' as const,
      activityId: 'sig-w',
      templateId: 'sig-tpl',
      status: 'active' as const,
      revision: 1,
      updatedAt: 1,
      width: 170,
      height: 170,
      svg: validSvg,
      hotspots: [{ id: 'tap', actionId: 'step', x: 0, y: 0, width: 170, height: 170, payload: { step: 2 } }],
    };
    expect(widgetHotspotSignature(frameA)).not.toBe(widgetHotspotSignature(frameB));

    // 8) performAction flushes queued pending state before executing action and rejects without overwriting when flush fails
    localStorage.clear();
    const actionFlushFs = createMemoryFs();
    let failActionFlush = false;
    const actionFlushKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      updateTemplateActivity: async (opts) => {
        if (failActionFlush) throw new Error('native update unavailable');
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const actionFlushStore = new CustomWidgetStore(actionFlushFs.fs, actionFlushKit);
    await actionFlushStore.create({
      id: 'flush-act-w',
      name: 'Flush Before Action',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
      activate: true,
    });
    failActionFlush = true;
    await actionFlushStore.setState('flush-act-w', { cups: 10 }, true);
    expect(actionFlushStore.require('flush-act-w').state.cups).toBe(10);

    await expect(actionFlushStore.performAction('flush-act-w', 'add-cup', 'add-cup')).rejects.toThrow('Could not sync pending changes');
    expect(actionFlushStore.require('flush-act-w').state.cups).toBe(10);

    failActionFlush = false;
    const afterFlushAct = await actionFlushStore.performAction('flush-act-w', 'add-cup', 'add-cup');
    expect(afterFlushAct.widget.state.cups).toBe(11);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'flush-act-w' })).activity?.state.cups).toBe(11);
    await actionFlushStore.syncAll();
    expect(actionFlushStore.require('flush-act-w').state.cups).toBe(11);

    // 9) Full-disk delete failure (endTemplateActivity + strict pending-delete persistence fail) leaves disk intact & rmdir uncalled
    localStorage.clear();
    const fullDiskMem = createMemoryFs();
    let failWriteEnospc = false;
    let rmdirCalls = 0;
    const fullDiskFs = {
      ...fullDiskMem.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failWriteEnospc) throw new Error('ENOSPC: no space left on device');
        return fullDiskMem.fs.writeFile(opts);
      },
      rmdir: async (opts: { path: string }) => {
        rmdirCalls += 1;
        return fullDiskMem.fs.rmdir(opts);
      },
    };
    failNativeEnd = true;
    const fullDiskStore = new CustomWidgetStore(fullDiskFs, delKit);
    await fullDiskStore.create({
      id: 'enospc-del-w',
      name: 'Full Disk Widget',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
    });
    failWriteEnospc = true;
    const lsThrowEnospc = spyOn(localStorage, 'setItem').mockImplementation((key: string) => {
      if (key === 'forgr_pending_widget_deletes_v1') throw new Error('QuotaExceededError');
    });
    try {
      await expect(fullDiskStore.delete('enospc-del-w')).rejects.toThrow('ENOSPC');
      expect(rmdirCalls).toBe(0);
      expect(fullDiskMem.files.has('mapp/widgets/enospc-del-w/widget.json')).toBe(true);
      expect(fullDiskStore.get('enospc-del-w')?.name).toBe('Full Disk Widget');
    } finally {
      lsThrowEnospc.mockRestore();
      failWriteEnospc = false;
      failNativeEnd = false;
    }

    const restartedAfterFullDisk = new CustomWidgetStore(fullDiskFs, delKit);
    await restartedAfterFullDisk.load();
    expect(restartedAfterFullDisk.get('enospc-del-w')?.name).toBe('Full Disk Widget');

    // 10) WAL delete failure (rmdir throws while journaled) leaves running native widget & state untouched
    localStorage.clear();
    const delRollbackMem = createMemoryFs();
    let failDelRollbackRmdir = false;
    let failDelRollbackNativeUpdate = false;
    let endActivityCalls = 0;
    const delRollbackFs = {
      ...delRollbackMem.fs,
      rmdir: async (opts: { path: string }) => {
        if (failDelRollbackRmdir) throw new Error('Permission denied');
        return delRollbackMem.fs.rmdir(opts);
      },
    };
    const delRollbackKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      endTemplateActivity: async (opts) => {
        endActivityCalls += 1;
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
      updateTemplateActivity: async (opts) => {
        if (failDelRollbackNativeUpdate) throw new Error('native update unavailable');
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const delRollbackStore = new CustomWidgetStore(delRollbackFs, delRollbackKit);
    await delRollbackStore.create({
      id: 'rollback-native-w',
      name: 'Rollback Native Advance',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
      activate: true,
    });
    await CapgoWidgetKit.performTemplateAction({
      activityId: 'rollback-native-w',
      actionId: 'add-cup',
      sourceId: 'add-cup',
    });
    endActivityCalls = 0;
    failDelRollbackRmdir = true;
    await expect(delRollbackStore.delete('rollback-native-w')).rejects.toThrow('Permission denied');
    expect(endActivityCalls).toBe(0);
    const nativeAfterAdvanceRollback = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'rollback-native-w' })).activity;
    expect(nativeAfterAdvanceRollback?.status).toBe('active');
    expect(nativeAfterAdvanceRollback?.state.cups).toBe(3);
    failDelRollbackRmdir = false;

    await delRollbackStore.create({
      id: 'rollback-queued-w',
      name: 'Rollback Queued Local',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
      activate: false,
    });
    failDelRollbackNativeUpdate = true;
    await delRollbackStore.setState('rollback-queued-w', { cups: 10 }, true);
    expect(delRollbackStore.require('rollback-queued-w').state.cups).toBe(10);

    failDelRollbackNativeUpdate = false;
    failDelRollbackRmdir = true;
    await expect(delRollbackStore.delete('rollback-queued-w')).rejects.toThrow('Permission denied');
    expect(delRollbackStore.require('rollback-queued-w').state.cups).toBe(10);
    failDelRollbackRmdir = false;
    await delRollbackStore.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'rollback-queued-w' })).activity?.state.cups).toBe(10);
  });

  test('retries pending activation across restart, serializes widget.set omitted fields via upsertWith, and preserves late action / failed restore across delete rollback', async () => {
    const validSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="10" y="40">{{state.cups}}</text></svg>';

    // 1) Failed native start on create({ activate: true }) persists pendingActiveId and activates on restart syncAll (including replacing prior active)
    localStorage.clear();
    const actRetryMem = createMemoryFs();
    let failNativeStart = true;
    const actRetryKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      startTemplateWidget: async (opts) => {
        if (failNativeStart) throw new Error('native offline');
        return CapgoWidgetKit.startTemplateWidget(opts);
      },
    };
    const actRetryStore = new CustomWidgetStore(actRetryMem.fs, actRetryKit);
    const offlineFirst = await actRetryStore.create({
      id: 'offline-first-w',
      name: 'Offline First',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: true,
    });
    expect(actRetryStore.getActiveId()).toBeNull();

    failNativeStart = false;
    const actRetryRestarted = new CustomWidgetStore(actRetryMem.fs, actRetryKit);
    await actRetryRestarted.syncAll();
    expect(actRetryRestarted.getActiveId()).toBe(offlineFirst.id);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: offlineFirst.id })).activity?.definition.metadata?.isDefault).toBe(true);

    // Also test replacing an existing active widget when create({ activate: true }) fails natively
    failNativeStart = true;
    const offlineSecond = await actRetryRestarted.create({
      id: 'offline-second-w',
      name: 'Offline Second',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
      activate: true,
    });
    expect(actRetryRestarted.getActiveId()).toBe(offlineFirst.id);

    failNativeStart = false;
    const actRetryRestarted2 = new CustomWidgetStore(actRetryMem.fs, actRetryKit);
    await actRetryRestarted2.syncAll();
    expect(actRetryRestarted2.getActiveId()).toBe(offlineSecond.id);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: offlineSecond.id })).activity?.definition.metadata?.isDefault).toBe(true);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: offlineFirst.id })).activity?.definition.metadata?.isDefault).toBe(false);

    // 2) Overlapping mapp.widget.set calls resolve omitted fields inside mutation queue without clobbering each other
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
    const ctxConcurrent = makeAppCtx('concurrentSet', 'Initial Tool Name');
    await cap('widget.set').run({
      name: 'Initial Widget',
      size: 'small',
      backgroundColor: '#1c1c1e',
      svg: validSvg,
      state: { cups: 0 },
    }, ctxConcurrent);
    await Promise.all([
      cap('widget.set').run({ name: 'Renamed Concurrent' }, ctxConcurrent),
      cap('widget.set').run({ backgroundColor: '#123456' }, ctxConcurrent),
    ]);
    const mergedConcurrent = customWidgetStore.require('app-concurrentSet');
    expect(mergedConcurrent.name).toBe('Renamed Concurrent');
    expect(mergedConcurrent.backgroundColor).toBe('#123456');

    // Also verify async delayed upsertWith read-modify-update serialization
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
    const delayedMem = createMemoryFs();
    const delayedKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      updateTemplateActivity: async (opts) => {
        await delay();
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const delayedUpsertStore = new CustomWidgetStore(delayedMem.fs, delayedKit);
    await delayedUpsertStore.create({
      id: 'atomic-upsert-w',
      name: 'Orig',
      backgroundColor: '#111111',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    await Promise.all([
      delayedUpsertStore.upsertWith('atomic-upsert-w', (ex) => ({ name: 'Updated Name', backgroundColor: ex!.backgroundColor })),
      delayedUpsertStore.upsertWith('atomic-upsert-w', (ex) => ({ name: ex!.name, backgroundColor: '#222222' })),
    ]);
    expect(delayedUpsertStore.require('atomic-upsert-w').name).toBe('Updated Name');
    expect(delayedUpsertStore.require('atomic-upsert-w').backgroundColor).toBe('#222222');

    // 3) Strict WAL delete aborts cleanly when all delete-journal stores fail, preserving running Focus Timers
    localStorage.clear();
    const walAbortMem = createMemoryFs();
    let walAbortEndCalls = 0;
    let walAbortRmdirCalls = 0;
    let failWalAbortJournal = false;
    const walAbortFs = {
      ...walAbortMem.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failWalAbortJournal && opts.path === 'mapp/widgets-pending-deletes.json') {
          throw new Error('Quota full');
        }
        return walAbortMem.fs.writeFile(opts);
      },
      rmdir: async (opts: { path: string }) => {
        walAbortRmdirCalls += 1;
        if (failWalAbortJournal) throw new Error('Permission denied');
        return walAbortMem.fs.rmdir(opts);
      },
    };
    const walAbortKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      endTemplateActivity: async (opts) => {
        walAbortEndCalls += 1;
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
    };
    const walAbortStore = new CustomWidgetStore(walAbortFs, walAbortKit);
    const focusTimerTemplate = STARTER_WIDGETS.find((w) => w.key === 'focus-timer')!;
    await walAbortStore.create({
      id: 'wal-abort-timer-w',
      name: 'WAL Abort Timer',
      size: 'small',
      definition: focusTimerTemplate.definition,
      state: focusTimerTemplate.state,
    });
    await walAbortStore.performAction('wal-abort-timer-w', 'toggle-timer', 'toggle');
    const timerBeforeAbort = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'wal-abort-timer-w' })).activity?.timers.focus;
    expect(timerBeforeAbort?.status).toBe('running');
    expect(typeof timerBeforeAbort?.startedAt).toBe('number');

    failWalAbortJournal = true;
    const origSetItem1 = localStorage.setItem.bind(localStorage);
    const lsBlockDel = spyOn(localStorage, 'setItem').mockImplementation((key: string, val: string) => {
      if (key === 'forgr_pending_widget_deletes_v1') throw new Error('QuotaExceededError');
      origSetItem1(key, val);
    });
    try {
      await expect(walAbortStore.delete('wal-abort-timer-w')).rejects.toThrow('Quota full');
      expect(walAbortEndCalls).toBe(0);
      expect(walAbortRmdirCalls).toBe(0);
      expect(walAbortStore.require('wal-abort-timer-w').name).toBe('WAL Abort Timer');
      const timerAfterAbort = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'wal-abort-timer-w' })).activity?.timers.focus;
      expect(timerAfterAbort?.status).toBe('running');
      expect(timerAfterAbort?.startedAt).toBe(timerBeforeAbort?.startedAt);
    } finally {
      lsBlockDel.mockRestore();
      failWalAbortJournal = false;
    }
  });

  test('resolves all CodeRabbit ec0c363 review findings and Codex active-reselection edge case', async () => {
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

    // [1] Reselecting already-synced active widget A clears pending activation of B
    localStorage.clear();
    const reselectMem = createMemoryFs();
    let failReselectStart = false;
    const reselectKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      startTemplateWidget: async (opts) => {
        if (failReselectStart) throw new Error('native offline');
        return CapgoWidgetKit.startTemplateWidget(opts);
      },
    };
    const reselectStore = new CustomWidgetStore(reselectMem.fs, reselectKit);
    await reselectStore.create({
      id: 'reselect-a',
      name: 'Widget A',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: true,
    });
    failReselectStart = true;
    await reselectStore.create({
      id: 'reselect-b',
      name: 'Widget B',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
      activate: true,
    });
    await reselectStore.setActive('reselect-a');

    failReselectStart = false;
    const reselectRestarted = new CustomWidgetStore(reselectMem.fs, reselectKit);
    await reselectRestarted.syncAll();
    expect(reselectRestarted.getActiveId()).toBe('reselect-a');
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'reselect-a' })).activity?.definition.metadata?.isDefault).toBe(true);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'reselect-b' })).activity?.definition.metadata?.isDefault).toBe(false);

    // [3] State-only AI update_widget inside updateWith preserves concurrent mini-app layout changes
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
    const layoutApp = makeAppCtx('layoutRace', 'Layout Tool');
    await cap('widget.set').run({
      name: 'Race Widget',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect width="170" height="170" fill="#111"/></svg>',
      state: { cups: 1 },
    }, layoutApp);
    const updatedSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><rect width="170" height="170" fill="#222"/><circle cx="85" cy="85" r="40"/></svg>';
    await Promise.all([
      cap('widget.set').run({ svg: updatedSvg }, layoutApp),
      runTool('update_widget', { id: 'app-layoutRace', state_json: JSON.stringify({ cups: 9 }) }, {
        openApp: async () => undefined,
        settle: async () => undefined,
      }),
    ]);
    const finalLayoutWidget = customWidgetStore.require('app-layoutRace');
    expect(finalLayoutWidget.state.cups).toBe(9);
    expect(finalLayoutWidget.definition.layouts.homeScreen?.svg).toContain('circle');

    // [4] Failed acknowledgeEvents retries on next flushWidgetEvents without redelivering to listeners
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
    const ackCapCtx = makeAppCtx('ackRetryApp', 'Ack Retry');
    const setCap = widgetCapGroup.capabilities.find((c) => c.name === 'widget.set')!;
    await setCap.run({
      name: 'Ack Retry Widget',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="10" y="40">{{state.n}}</text></svg>',
      hotspots: [{ id: 'tap', actionId: 'inc', x: 0, y: 0, width: 170, height: 170, label: 'Inc', role: 'button' }],
      actions: [{ id: 'inc', patches: [{ op: 'increment', path: 'n', amount: 1 }] }],
      state: { n: 0 },
    }, ackCapCtx);
    await CapgoWidgetKit.performTemplateAction({ activityId: 'app-ackRetryApp', actionId: 'inc', sourceId: 'tap' });

    const origAck = customWidgetStore.acknowledgeEvents.bind(customWidgetStore);
    let failAck = true;
    const ackSpy = spyOn(customWidgetStore, 'acknowledgeEvents').mockImplementation(async (...args) => {
      if (failAck) return false;
      return origAck(...args);
    });
    const prevWinAck = (globalThis as unknown as { window?: unknown }).window;
    const ackHandlers = new Set<(e: { source: unknown; data: unknown }) => void>();
    (globalThis as unknown as { window: unknown }).window = {
      addEventListener: (ev: string, fn: (e: { source: unknown; data: unknown }) => void) => {
        if (ev === 'message') ackHandlers.add(fn);
      },
      removeEventListener: (ev: string, fn: (e: { source: unknown; data: unknown }) => void) => {
        if (ev === 'message') ackHandlers.delete(fn);
      },
    };
    const ackPosted: string[] = [];
    const sendAckBridge = (data: unknown) => {
      for (const fn of ackHandlers) fn({ source: ackFakeWin, data });
    };
    const ackFakeWin = {
      postMessage: (msg: { __mapp?: string; name?: string; payload?: { eventId?: string } }) => {
        if (msg.__mapp === 'event' && msg.name === 'widget.action' && msg.payload?.eventId) {
          ackPosted.push(msg.payload.eventId);
          sendAckBridge({ __mapp: 'event-ack', name: 'widget.action', eventId: msg.payload.eventId, handled: true });
        }
      },
    };
    const ackBridge = new AppBridge({ contentWindow: ackFakeWin } as unknown as HTMLIFrameElement, ackCapCtx.app, {
      requestSecret: async () => ({ saved: false }),
      goHome: () => undefined,
      openEditor: () => undefined,
      openSwitcher: () => undefined,
    });
    try {
      sendAckBridge({ __mapp: 'subscribe', name: 'widget.action' });
      await ackBridge.flushWidgetEvents();
      expect(ackPosted).toHaveLength(1);
      expect(await customWidgetStore.listPendingEvents(['app-ackRetryApp'])).toHaveLength(1);

      failAck = false;
      await ackBridge.flushWidgetEvents();
      expect(ackPosted).toHaveLength(1);
      expect(await customWidgetStore.listPendingEvents(['app-ackRetryApp'])).toHaveLength(0);
    } finally {
      ackBridge.dispose();
      ackSpy.mockRestore();
      if (prevWinAck === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window?: unknown }).window = prevWinAck;
    }

    // [5] Queued ownership reassignment invalidates queued setState / perform / remove and stops events
    localStorage.clear();
    customWidgetStore.resetMemoryOnly();
    const ownerCtxA = makeAppCtx('ownA', 'Owner A');
    const ownerCtxB = makeAppCtx('ownB', 'Owner B');
    await setCap.run({
      id: 'shared-own-id',
      name: 'Owned A',
      size: 'small',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 170 170"><text x="10" y="40">{{state.n}}</text></svg>',
      hotspots: [{ id: 'tap', actionId: 'inc', x: 0, y: 0, width: 170, height: 170, label: 'Inc', role: 'button' }],
      actions: [{ id: 'inc', patches: [{ op: 'increment', path: 'n', amount: 1 }] }],
      state: { n: 0 },
    }, ownerCtxA);
    const createdOwnedId = resolveAppWidgetId(ownerCtxA, 'shared-own-id');
    await CapgoWidgetKit.performTemplateAction({ activityId: createdOwnedId, actionId: 'inc', sourceId: 'tap' });
    const eventsBeforeAck = await customWidgetStore.listPendingEvents([createdOwnedId]);
    expect(eventsBeforeAck).toHaveLength(1);

    const captureErr = (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof Error ? e.message : String(e)));
    const slowReassign = customWidgetStore.update(createdOwnedId, { appId: 'ownB' });
    const queuedStateErr = captureErr(cap('widget.setState').run({ state: { n: 99 }, opts: { id: createdOwnedId } }, ownerCtxA));
    const queuedPerformErr = captureErr(cap('widget.perform').run({ actionId: 'inc', opts: { id: createdOwnedId } }, ownerCtxA));
    const queuedRemoveErr = captureErr(cap('widget.remove').run({ id: createdOwnedId }, ownerCtxA));
    const queuedEventsErr = captureErr(cap('widget.events').run({ id: createdOwnedId }, ownerCtxA));
    const [, stateErr, performErr, removeErr, eventsErr] = await Promise.all([
      slowReassign,
      queuedStateErr,
      queuedPerformErr,
      queuedRemoveErr,
      queuedEventsErr,
    ]);
    expect(stateErr).toContain('does not belong');
    expect(performErr).toContain('does not belong');
    expect(removeErr).toContain('does not belong');
    expect(eventsErr).toContain('does not belong');
    await cap('widget.ack').run({ eventIds: [eventsBeforeAck[0].eventId] }, ownerCtxA);
    expect(await customWidgetStore.listPendingEvents([createdOwnedId])).toHaveLength(1);
    expect(customWidgetStore.require(createdOwnedId).appId).toBe(ownerCtxB.app.id);

    // [7] Disk-backed failed native update persists to mapp/widgets-pending-updates.json when localStorage throws; rejects when all durable stores fail
    localStorage.clear();
    const pendUpdMem = createMemoryFs();
    let failPendUpdNative = true;
    const pendUpdKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      updateTemplateActivity: async (opts) => {
        if (failPendUpdNative) throw new Error('native offline');
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const pendUpdStore = new CustomWidgetStore(pendUpdMem.fs, pendUpdKit);
    await pendUpdStore.create({
      id: 'pend-upd-w',
      name: 'Pending Update Disk',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    const origSetItem3 = localStorage.setItem.bind(localStorage);
    const lsThrowPendUpd = spyOn(localStorage, 'setItem').mockImplementation((key: string, val: string) => {
      if (key === 'forgr_pending_widget_updates_v1') throw new Error('QuotaExceededError');
      origSetItem3(key, val);
    });
    try {
      await pendUpdStore.update('pend-upd-w', { name: 'Edited Offline Name' });
      expect(pendUpdMem.files.has('mapp/widgets-pending-updates.json')).toBe(true);
    } finally {
      lsThrowPendUpd.mockRestore();
    }
    localStorage.removeItem('forgr_pending_widget_updates_v1');
    failPendUpdNative = false;
    const pendUpdRestarted = new CustomWidgetStore(pendUpdMem.fs, pendUpdKit);
    await pendUpdRestarted.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'pend-upd-w' })).activity?.definition.metadata?.name).toBe('Edited Offline Name');

    // When all durable stores fail for pendingNativeUpdates in fallback mode, update() rejects
    const fbPendUpdStore = new CustomWidgetStore({
      readdir: async () => { throw new Error('IndexedDB unavailable'); },
      readFile: async () => ({ data: '' }),
      writeFile: async () => ({ uri: 'file://unused' }),
      rmdir: async () => undefined,
    }, pendUpdKit);
    await fbPendUpdStore.create({
      id: 'fb-pend-upd-w',
      name: 'FB Pending',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    failPendUpdNative = true;
    const origSetItem4 = localStorage.setItem.bind(localStorage);
    const lsThrowPendUpd2 = spyOn(localStorage, 'setItem').mockImplementation((key: string, val: string) => {
      if (key === 'forgr_pending_widget_updates_v1') throw new Error('QuotaExceededError');
      origSetItem4(key, val);
    });
    try {
      await expect(fbPendUpdStore.update('fb-pend-upd-w', { name: 'Should Reject' })).rejects.toThrow('QuotaExceededError');
    } finally {
      lsThrowPendUpd2.mockRestore();
      failPendUpdNative = false;
    }

    // [8] Failed promotion of replacement default B after deleting A is repaired on next healthy syncAll()
    localStorage.clear();
    const repDefMem = createMemoryFs();
    let failPromB = false;
    const repDefKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      updateTemplateActivity: async (opts) => {
        if (failPromB && opts.activityId === 'rep-b') throw new Error('promote B failed');
        return CapgoWidgetKit.updateTemplateActivity(opts);
      },
    };
    const repDefStore = new CustomWidgetStore(repDefMem.fs, repDefKit);
    await repDefStore.create({
      id: 'rep-b',
      name: 'Rep B',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
      activate: false,
    });
    await repDefStore.create({
      id: 'rep-a',
      name: 'Rep A',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
      activate: true,
    });
    failPromB = true;
    await repDefStore.delete('rep-a');
    expect(repDefStore.getActiveId()).toBe('rep-b');
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'rep-b' })).activity?.definition.metadata?.isDefault).toBe(false);

    failPromB = false;
    const repDefRestarted = new CustomWidgetStore(repDefMem.fs, repDefKit);
    await repDefRestarted.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'rep-b' })).activity?.definition.metadata?.isDefault).toBe(true);

    // [9] Failed writeWidgetFile during reconcileFromNative / syncAll keeps that widget retryable while earlier saved widgets emit
    localStorage.clear();
    const partialMem = createMemoryFs();
    let failWritePartial = false;
    const partialFs = {
      ...partialMem.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failWritePartial && opts.path.includes('partial-fail')) throw new Error('disk write failed');
        return partialMem.fs.writeFile(opts);
      },
    };
    const partialStore = new CustomWidgetStore(partialFs, CapgoWidgetKit);
    await partialStore.create({
      id: 'partial-ok',
      name: 'Partial OK',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    await partialStore.create({
      id: 'partial-fail',
      name: 'Partial Fail',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    await delay();
    await CapgoWidgetKit.performTemplateAction({ activityId: 'partial-ok', actionId: 'add-cup', sourceId: 'add-cup' });
    await CapgoWidgetKit.performTemplateAction({ activityId: 'partial-fail', actionId: 'add-cup', sourceId: 'add-cup' });

    failWritePartial = true;
    let partialEmits = 0;
    const unsubPartial = partialStore.onChange(() => { partialEmits += 1; });
    await partialStore.reconcileFromNative();
    expect(partialEmits).toBe(1);
    expect(partialStore.require('partial-ok').state.cups).toBe(1);
    expect(partialStore.require('partial-fail').state.cups).toBe(0);

    failWritePartial = false;
    await partialStore.reconcileFromNative();
    expect(partialEmits).toBe(2);
    expect(partialStore.require('partial-fail').state.cups).toBe(1);
    unsubPartial();

    // [11] Failed update() attaching appId to unlinked widget leaves appId absent on live record
    localStorage.clear();
    const attachMem = createMemoryFs();
    let failAttachWrite = false;
    const attachFs = {
      ...attachMem.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failAttachWrite && opts.path.includes('unlinked-w')) throw new Error('write error');
        return attachMem.fs.writeFile(opts);
      },
    };
    const attachStore = new CustomWidgetStore(attachFs, CapgoWidgetKit);
    await attachStore.create({
      id: 'unlinked-w',
      name: 'Unlinked',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    failAttachWrite = true;
    await expect(attachStore.update('unlinked-w', { appId: 'some-app' })).rejects.toThrow('write error');
    expect('appId' in attachStore.require('unlinked-w')).toBe(false);
    expect(attachStore.require('unlinked-w').appId).toBeUndefined();
    failAttachWrite = false;

    // [12] Failed rmdir during delete() of running Focus Timer preserves timer status and endsAt natively
    localStorage.clear();
    const timerMem = createMemoryFs();
    let failTimerRmdir = false;
    let timerEndCalls = 0;
    const timerFs = {
      ...timerMem.fs,
      rmdir: async (opts: { path: string }) => {
        if (failTimerRmdir) throw new Error('rmdir failed');
        return timerMem.fs.rmdir(opts);
      },
    };
    const timerKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      endTemplateActivity: async (opts) => {
        timerEndCalls += 1;
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
    };
    const timerStore = new CustomWidgetStore(timerFs, timerKit);
    const focusTpl = STARTER_WIDGETS.find((w) => w.key === 'focus-timer')!;
    await timerStore.create({
      id: 'timer-wal-w',
      name: 'Focus WAL',
      size: 'small',
      definition: focusTpl.definition,
      state: focusTpl.state,
    });
    await timerStore.performAction('timer-wal-w', 'toggle-timer', 'toggle');
    const beforeDelTimer = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'timer-wal-w' })).activity?.timers.focus;
    expect(beforeDelTimer?.status).toBe('running');
    expect(typeof beforeDelTimer?.startedAt).toBe('number');

    failTimerRmdir = true;
    timerEndCalls = 0;
    await expect(timerStore.delete('timer-wal-w')).rejects.toThrow('rmdir failed');
    expect(timerEndCalls).toBe(0);
    const afterDelTimer = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'timer-wal-w' })).activity?.timers.focus;
    expect(afterDelTimer?.status).toBe('running');
    expect(afterDelTimer?.startedAt).toBe(beforeDelTimer?.startedAt);
    failTimerRmdir = false;

    // [13] & [14] parseSvgViewBox & ensureSvgRoot skip XML PIs and decode XML character references
    const piSvg = '<?xml version="1.0"?><?note <svg viewBox="100 0 170 170"> ?><svg viewBox="&#49;0 0 170 170"><rect width="170" height="170"/></svg>';
    expect(parseSvgViewBox(piSvg, 360, 170)).toEqual({ minX: 10, minY: 0, width: 170, height: 170 });

    const piMissingVb = '<?note <svg viewBox="100 0 170 170"> ?><svg><rect width="170" height="170"/></svg>';
    const fixedPi = ensureSvgRoot(piMissingVb, 170, 170);
    expect(fixedPi.startsWith('<?note <svg viewBox="100 0 170 170"> ?><svg ')).toBe(true);
    expect(fixedPi).toContain('viewBox="0 0 170 170"');
    expect(parseSvgViewBox('<?xml version="1.0"?><svg viewBox="&#x31;0 &#50;0 170 170"/>', 100, 100)).toEqual({
      minX: 10,
      minY: 20,
      width: 170,
      height: 170,
    });
  });

  test('distinguishes versioned pending journal replicas, handles partial rmdir cleanly, and aligns XML entity rules', async () => {
    // 1) Codex P2 & Claude #2: stale disk pending-updates replica never resurrects after localStorage clears
    localStorage.clear();
    const verMem1 = createMemoryFs();
    let failVer1Start = true;
    let failVer1PendUpdDisk = false;
    const verFs1 = {
      ...verMem1.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failVer1PendUpdDisk && opts.path === 'mapp/widgets-pending-updates.json') {
          throw new Error('disk journal busy');
        }
        return verMem1.fs.writeFile(opts);
      },
    };
    const verKit1: WidgetKitAdapter = {
      ...createSpyKit().kit,
      startTemplateWidget: async (opts) => {
        if (failVer1Start) throw new Error('native offline');
        return CapgoWidgetKit.startTemplateWidget(opts);
      },
    };
    const verStore1 = new CustomWidgetStore(verFs1, verKit1);
    await verStore1.create({
      id: 'ver-upd-disk-stale',
      name: 'Versioned Disk Stale',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
    });
    expect(verMem1.files.get('mapp/widgets-pending-updates.json')).toContain('"v":1');
    expect(localStorage.getItem('forgr_pending_widget_updates_v1')).toContain('"v":1');

    failVer1Start = false;
    failVer1PendUpdDisk = true;
    await verStore1.syncAll();
    expect(verMem1.files.get('mapp/widgets-pending-updates.json')).toContain('"v":1');
    expect(localStorage.getItem('forgr_pending_widget_updates_v1')).toBe('{"v":2,"entries":{}}');

    failVer1PendUpdDisk = false;
    await CapgoWidgetKit.performTemplateAction({
      activityId: 'ver-upd-disk-stale',
      actionId: 'add-cup',
      sourceId: 'add-cup',
    });

    const restartedVer1 = new CustomWidgetStore(verFs1, verKit1);
    await restartedVer1.syncAll();
    expect(restartedVer1.require('ver-upd-disk-stale').state.cups).toBe(3);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'ver-upd-disk-stale' })).activity?.state.cups).toBe(3);
    expect(verMem1.files.get('mapp/widgets-pending-updates.json')).toBe('{"v":2,"entries":{}}');

    // 2) Symmetric case: localStorage fails on clear while disk write succeeds
    localStorage.clear();
    const verMem2 = createMemoryFs();
    let failVer2Start = true;
    const verKit2: WidgetKitAdapter = {
      ...createSpyKit().kit,
      startTemplateWidget: async (opts) => {
        if (failVer2Start) throw new Error('native offline');
        return CapgoWidgetKit.startTemplateWidget(opts);
      },
    };
    const verStore2 = new CustomWidgetStore(verMem2.fs, verKit2);
    await verStore2.create({
      id: 'ver-upd-ls-stale',
      name: 'Versioned LS Stale',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
    });

    failVer2Start = false;
    const origSetItemSym = localStorage.setItem.bind(localStorage);
    const lsBlockSym = spyOn(localStorage, 'setItem').mockImplementation((key: string, val: string) => {
      if (key === 'forgr_pending_widget_updates_v1') throw new Error('QuotaExceededError');
      origSetItemSym(key, val);
    });
    try {
      await verStore2.syncAll();
    } finally {
      lsBlockSym.mockRestore();
    }
    expect(localStorage.getItem('forgr_pending_widget_updates_v1')).toContain('"v":1');
    expect(verMem2.files.get('mapp/widgets-pending-updates.json')).toBe('{"v":2,"entries":{}}');

    await CapgoWidgetKit.performTemplateAction({
      activityId: 'ver-upd-ls-stale',
      actionId: 'add-cup',
      sourceId: 'add-cup',
    });

    const restartedVer2 = new CustomWidgetStore(verMem2.fs, verKit2);
    await restartedVer2.syncAll();
    expect(restartedVer2.require('ver-upd-ls-stale').state.cups).toBe(3);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'ver-upd-ls-stale' })).activity?.state.cups).toBe(3);

    // 3) Legacy unversioned disk journal loads cleanly without localStorage, while cleared v=1 localStorage beats legacy disk
    localStorage.clear();
    const legMem = createMemoryFs();
    const legStore = new CustomWidgetStore(legMem.fs, CapgoWidgetKit);
    await legStore.create({
      id: 'legacy-upd-w',
      name: 'Legacy Before',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 7, goal: 8 },
    });
    await legStore.update('legacy-upd-w', { name: 'Legacy Edited', state: { cups: 7, goal: 8 } });
    // Simulate a legacy unversioned pending-updates file while native lags behind
    await CapgoWidgetKit.updateTemplateActivity({
      activityId: 'legacy-upd-w',
      state: { cups: 1, goal: 8 },
    });
    localStorage.removeItem('forgr_pending_widget_updates_v1');
    legMem.files.set('mapp/widgets-pending-updates.json', '{"legacy-upd-w":true}');
    const legRestarted = new CustomWidgetStore(legMem.fs, CapgoWidgetKit);
    await legRestarted.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'legacy-upd-w' })).activity?.state.cups).toBe(7);

    // Now native increments to 8; cleared v=1 localStorage beats stale unversioned legacy disk replica
    await CapgoWidgetKit.performTemplateAction({
      activityId: 'legacy-upd-w',
      actionId: 'add-cup',
      sourceId: 'add-cup',
    });
    legMem.files.set('mapp/widgets-pending-updates.json', '{"legacy-upd-w":true}');
    const legRestarted2 = new CustomWidgetStore(legMem.fs, CapgoWidgetKit);
    await legRestarted2.syncAll();
    expect(legRestarted2.require('legacy-upd-w').state.cups).toBe(8);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'legacy-upd-w' })).activity?.state.cups).toBe(8);

    // 4) Stale disk pending-deletes replica is ignored & healed when localStorage holds newer empty snapshot
    localStorage.clear();
    const delVerMem = createMemoryFs();
    let failDelVerEnd = true;
    let failDelVerDiskWrite = false;
    const delVerFs = {
      ...delVerMem.fs,
      writeFile: async (opts: { path: string; data: string | Blob }) => {
        if (failDelVerDiskWrite && opts.path === 'mapp/widgets-pending-deletes.json') {
          throw new Error('disk journal busy');
        }
        return delVerMem.fs.writeFile(opts);
      },
    };
    const delVerKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      endTemplateActivity: async (opts) => {
        if (failDelVerEnd) throw new Error('native offline');
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
    };
    const delVerStore = new CustomWidgetStore(delVerFs, delVerKit);
    await delVerStore.create({
      id: 'del-ver-w',
      name: 'Del Ver',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 0, goal: 8 },
    });
    await delVerStore.delete('del-ver-w');
    expect(delVerMem.files.get('mapp/widgets-pending-deletes.json')).toContain('"v":1');

    failDelVerEnd = false;
    failDelVerDiskWrite = true;
    await delVerStore.syncAll();
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).toBe('{"v":2,"ids":[]}');
    expect(delVerMem.files.get('mapp/widgets-pending-deletes.json')).toContain('"v":1');

    failDelVerDiskWrite = false;
    const delVerRestarted = new CustomWidgetStore(delVerFs, delVerKit);
    await delVerRestarted.syncAll();
    expect(delVerMem.files.get('mapp/widgets-pending-deletes.json')).toBe('{"v":2,"ids":[]}');

    // 5) Claude #1: Partial rmdir removes widget.json before failing with EBUSY -> keeps journal & cleans native
    localStorage.clear();
    const partMem = createMemoryFs();
    let triggerPartialRmdir = false;
    let failPartNativeEnd = false;
    const partFs = {
      ...partMem.fs,
      rmdir: async (opts: { path: string }) => {
        if (triggerPartialRmdir) {
          partMem.files.delete(`${opts.path}/widget.json`);
          throw new Error('EBUSY: resource busy');
        }
        return partMem.fs.rmdir(opts);
      },
    };
    const partKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      endTemplateActivity: async (opts) => {
        if (failPartNativeEnd) throw new Error('native offline');
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
    };
    const partStore = new CustomWidgetStore(partFs, partKit);
    await partStore.create({
      id: 'partial-offline-w',
      name: 'Partial Offline',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 1, goal: 8 },
    });
    await partStore.create({
      id: 'partial-online-w',
      name: 'Partial Online',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
    });

    // Sub-case A: native offline when partial rmdir fails -> resolves without false error, retains journal across restart, and syncAll() cleans native
    triggerPartialRmdir = true;
    failPartNativeEnd = true;
    await partStore.delete('partial-offline-w');
    expect(partStore.get('partial-offline-w')).toBeUndefined();
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).toContain('partial-offline-w');
    await partStore.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'partial-offline-w' })).activity?.status).toBe('active');

    failPartNativeEnd = false;
    triggerPartialRmdir = false;
    const partRestarted = new CustomWidgetStore(partFs, partKit);
    await partRestarted.syncAll();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'partial-offline-w' })).activity?.status).toBe('ended');

    // Sub-case B: native online when partial rmdir fails -> resolves cleanly, removes widget, and ends native immediately
    triggerPartialRmdir = true;
    await partRestarted.delete('partial-online-w');
    triggerPartialRmdir = false;
    expect(partRestarted.get('partial-online-w')).toBeUndefined();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'partial-online-w' })).activity?.status).toBe('ended');

    // 5b) Claude fallback test gap: rmdir fails + non-ENOENT readFile (EIO) returns 'unknown' and preserves journal safely across both outcomes
    localStorage.clear();
    const eioMem = createMemoryFs();
    let failEioRmdir = false;
    let unlinkBeforeEio = false;
    let failEioReadWidget = false;
    let eioEndCalls = 0;
    const eioFs = {
      ...eioMem.fs,
      readFile: async (opts: { path: string }) => {
        if (failEioReadWidget && opts.path.endsWith('/widget.json')) {
          throw Object.assign(new Error('EIO: input/output error'), { code: 'EIO' });
        }
        return eioMem.fs.readFile(opts);
      },
      rmdir: async (opts: { path: string }) => {
        if (unlinkBeforeEio) {
          eioMem.files.delete(`${opts.path}/widget.json`);
        }
        if (failEioRmdir) {
          throw Object.assign(new Error('EIO: rmdir I/O error'), { code: 'EIO' });
        }
        return eioMem.fs.rmdir(opts);
      },
    };
    const eioKit: WidgetKitAdapter = {
      ...createSpyKit().kit,
      endTemplateActivity: async (opts) => {
        eioEndCalls += 1;
        return CapgoWidgetKit.endTemplateActivity(opts);
      },
    };
    const eioFocusTpl = STARTER_WIDGETS.find((w) => w.key === 'focus-timer')!;
    const eioStore = new CustomWidgetStore(eioFs, eioKit);
    await eioStore.create({
      id: 'eio-survives-w',
      name: 'EIO Survives',
      size: 'small',
      definition: eioFocusTpl.definition,
      state: eioFocusTpl.state,
    });
    await eioStore.performAction('eio-survives-w', 'toggle-timer', 'toggle');
    const eioTimerBefore = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'eio-survives-w' })).activity?.timers.focus;
    expect(eioTimerBefore?.status).toBe('running');
    await eioStore.create({
      id: 'eio-unlinked-w',
      name: 'EIO Unlinked',
      size: 'small',
      definition: STARTER_WIDGETS[0].definition,
      state: { cups: 2, goal: 8 },
    });

    // Outcome A: widget.json survived on disk while both rmdir and stat readFile failed with EIO
    failEioRmdir = true;
    unlinkBeforeEio = false;
    failEioReadWidget = true;
    eioEndCalls = 0;
    await expect(eioStore.delete('eio-survives-w')).rejects.toThrow('EIO');
    expect(eioEndCalls).toBe(0);
    expect(eioStore.get('eio-survives-w')?.name).toBe('EIO Survives');
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).toContain('eio-survives-w');

    // Codex P2 (4930796902): if EIO persists on the next startup syncAll(), load() skips the unreadable folder,
    // so syncAll() must retain pendingNativeDeletes and NOT call endTemplateActivity or lose the running timer.
    const eioStillFailing = new CustomWidgetStore(eioFs, eioKit);
    await eioStillFailing.syncAll();
    expect(eioEndCalls).toBe(0);
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).toContain('eio-survives-w');
    const eioNativeWhileFailing = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'eio-survives-w' })).activity;
    expect(eioNativeWhileFailing?.status).toBe('active');
    expect(eioNativeWhileFailing?.timers.focus?.status).toBe('running');
    expect(eioNativeWhileFailing?.timers.focus?.startedAt).toBe(eioTimerBefore?.startedAt);

    // Once I/O recovers, restart + syncAll() sees widget on disk, drops pending delete, and leaves native active
    failEioRmdir = false;
    failEioReadWidget = false;
    const eioRestarted1 = new CustomWidgetStore(eioFs, eioKit);
    await eioRestarted1.syncAll();
    expect(eioRestarted1.get('eio-survives-w')?.name).toBe('EIO Survives');
    const eioNativeRecovered = (await CapgoWidgetKit.getTemplateActivity({ activityId: 'eio-survives-w' })).activity;
    expect(eioNativeRecovered?.status).toBe('active');
    expect(eioNativeRecovered?.timers.focus?.status).toBe('running');
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).not.toContain('eio-survives-w');

    // Outcome B: widget.json was unlinked before EIO rmdir + EIO readFile -> journal stays armed through persistent EIO, then syncAll() cleans native
    failEioRmdir = true;
    unlinkBeforeEio = true;
    failEioReadWidget = true;
    eioEndCalls = 0;
    await expect(eioRestarted1.delete('eio-unlinked-w')).rejects.toThrow('EIO');
    expect(eioEndCalls).toBe(0);
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).toContain('eio-unlinked-w');

    const eioUnlinkedStillFailing = new CustomWidgetStore(eioFs, eioKit);
    await eioUnlinkedStillFailing.syncAll();
    expect(eioEndCalls).toBe(0);
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'eio-unlinked-w' })).activity?.status).toBe('active');
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).toContain('eio-unlinked-w');

    failEioRmdir = false;
    unlinkBeforeEio = false;
    failEioReadWidget = false;
    const eioRestarted2 = new CustomWidgetStore(eioFs, eioKit);
    await eioRestarted2.syncAll();
    expect(eioRestarted2.get('eio-unlinked-w')).toBeUndefined();
    expect((await CapgoWidgetKit.getTemplateActivity({ activityId: 'eio-unlinked-w' })).activity?.status).toBe('ended');
    expect(localStorage.getItem('forgr_pending_widget_deletes_v1')).not.toContain('eio-unlinked-w');

    // 6) Claude #3: XML entity decoder handles long zero-padded hex refs and rejects uppercase #X
    expect(parseSvgViewBox('<svg viewBox="&#x00000000000000000031;0 0 170 170"/>', 100, 100)).toEqual({
      minX: 10,
      minY: 0,
      width: 170,
      height: 170,
    });
    expect(parseSvgViewBox('<svg viewBox="&#X31;0 0 170 170"/>', 120, 80)).toEqual({
      minX: 0,
      minY: 0,
      width: 120,
      height: 80,
    });
  });
});
