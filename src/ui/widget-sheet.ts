import { h, icon } from './dom';
import type { ResolvedSvgTemplateLayout, SvgTemplateHotspot } from '@capgo/capacitor-widget-kit';
import type { MiniAppMeta } from '../apps/store';
import { customWidgetStore, type CustomWidgetMeta } from '../widget/custom';
import { STARTER_WIDGETS, type StarterWidgetTemplate } from '../widget/templates';
import { parseSvgViewBox, svgToDataUri } from '../widget/validate';
import {
  buildWidgetState,
  columns,
  LAYOUTS,
  pinLimit,
  pinnedIds,
  setWidgetLayout,
  SIZES,
  toggleWidgetTool,
  visibleTools,
  type WidgetApp,
  type WidgetConfig,
  type WidgetSize,
} from '../widget/layout';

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

export function buildWidgetSettings(options: {
  apps: WidgetApp[];
  config: WidgetConfig;
  size: WidgetSize;
  onConfig: (config: WidgetConfig, notice?: string) => void;
  onSize: (size: WidgetSize) => void;
}): HTMLElement {
  const { apps, config, size } = options;
  const state = buildWidgetState(config, apps);
  const shown = visibleTools(state, size);
  const layout = LAYOUTS.find((item) => item.id === config.layout) ?? LAYOUTS[0];
  const pinned = new Set(pinnedIds(config, apps));
  const root = h('div', { class: 'widget-settings' });

  const stage = h('div', { class: 'widget-stage' });
  const card = h('div', { class: `widget-card ${size} ${config.layout}${config.layout === 'open' ? ' open-layout' : ''}` });
  if (config.layout === 'open') {
    card.append(h('button', {
      class: 'w-open',
      type: 'button',
      'data-focus-key': 'launcher-preview:open',
      'aria-label': 'Open Forgr',
      onclick: () => options.onConfig(config, 'On your Home Screen this opens Forgr'),
    }, h('strong', {}, 'Forgr'), h('span', {}, 'Open')));
  } else if (!shown.length) {
    card.append(h('p', { class: 'w-empty' }, 'Pin a tool below'));
  } else {
    const cols = columns(config.layout, size);
    card.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    card.style.gridTemplateRows = `repeat(${Math.ceil(shown.length / cols)}, minmax(0, 1fr))`;
    for (const tool of shown) {
      card.append(h('button', {
        class: 'w-btn',
        type: 'button',
        'data-focus-key': `launcher-preview:${tool.id}`,
        'aria-label': `Open ${tool.name}`,
        onclick: () => options.onConfig(config, `On your Home Screen this opens ${tool.name}`),
      },
      h('span', { class: 'w-emoji', style: `background:${tool.color}` }, tool.emoji),
      h('span', { class: 'w-name' }, tool.name)));
    }
  }
  stage.append(card);

  root.append(
    stage,
    h('div', { class: 'segment', role: 'group', 'aria-label': 'Widget size' },
      ...SIZES.map((item) => h('button', {
        type: 'button',
        'data-focus-key': `launcher-size:${item.id}`,
        class: item.id === size ? 'on' : '',
        'aria-pressed': item.id === size ? 'true' : 'false',
        onclick: () => options.onSize(item.id),
      }, item.label))),
    h('div', { class: 'segment layout', role: 'group', 'aria-label': 'Button layout' },
      ...LAYOUTS.map((item) => h('button', {
        type: 'button',
        'data-focus-key': `launcher-layout:${item.id}`,
        class: item.id === config.layout ? 'on' : '',
        'aria-pressed': item.id === config.layout ? 'true' : 'false',
        onclick: () => options.onConfig(setWidgetLayout(config, item.id)),
      }, item.label))),
    h('p', { class: 'group-footer' }, layout.detail),
  );

  if (config.layout !== 'open') {
    const cap = pinLimit(config.layout);
    root.append(h('div', { class: 'section-label' }, `Tools · ${pinned.size}/${cap}`));
    const group = h('div', { class: 'group' });
    if (!apps.length) {
      group.append(h('div', { class: 'row' }, h('span', { class: 'row-sub' }, 'Make a tool first, then pin it here.')));
    }
    const ordered = [
      ...pinnedIds(config, apps).flatMap((id) => {
        const app = apps.find((item) => item.id === id);
        return app ? [app] : [];
      }),
      ...apps.filter((app) => !pinned.has(app.id)),
    ];
    for (const app of ordered) {
      const on = pinned.has(app.id);
      group.append(h('button', {
        class: 'row',
        type: 'button',
        'data-focus-key': `launcher-pin:${app.id}`,
        'aria-pressed': on ? 'true' : 'false',
        onclick: () => {
          const next = toggleWidgetTool(config, apps, app.id);
          options.onConfig(next.config, next.full ? `${layout.label} holds ${cap} tools` : undefined);
        },
      },
      h('span', { class: 'tile small', style: `--tile:${app.color}` }, app.emoji),
      h('span', { class: 'row-title' }, app.name),
      on ? icon('check', 'icon row-icon on') : h('span', { class: 'row-icon' })));
    }
    root.append(group);
  }

  root.append(h('p', { class: 'group-footer' },
    'Touch and hold the Home Screen, tap +, then Forgr. Small, medium and large are all there. Each button opens that tool.'));
  return root;
}

export function buildWidgetsTabs(
  tab: 'custom' | 'launcher',
  onTab: (next: 'custom' | 'launcher') => void,
): HTMLElement {
  const tabs: Array<{ id: 'custom' | 'launcher'; label: string }> = [
    { id: 'custom', label: 'Custom Widgets' },
    { id: 'launcher', label: 'Quick Launch' },
  ];
  return h('div', { class: 'segment widget-tabs', role: 'tablist', 'aria-label': 'Widget type' },
    ...tabs.map((item) => h('button', {
      type: 'button',
      role: 'tab',
      'data-focus-key': `tab:${item.id}`,
      class: item.id === tab ? 'on' : '',
      'aria-selected': item.id === tab ? 'true' : 'false',
      onclick: () => onTab(item.id),
    }, item.label)));
}

export function buildCustomWidgetsSheet(options: {
  widgets: CustomWidgetMeta[];
  selectedId: string | null;
  activeId: string | null;
  size: WidgetSize;
  apps: MiniAppMeta[];
  statusText: string | null;
  onSelect: (id: string) => void;
  onSize: (size: WidgetSize) => void;
  onAction: (widget: CustomWidgetMeta, hotspot: SvgTemplateHotspot) => void;
  onSetActive: (widget: CustomWidgetMeta) => void;
  onEdit: (widget: CustomWidgetMeta | null) => void;
  onOpenApp: (appId: string) => void;
  onDelete: (widget: CustomWidgetMeta) => void;
  onInstallTemplate: (template: StarterWidgetTemplate) => void;
}): HTMLElement {
  const { widgets, selectedId, activeId, size, apps, statusText } = options;
  const selected = (selectedId ? widgets.find((w) => w.id === selectedId) : undefined) ?? widgets[0];
  const root = h('div', { class: 'widget-settings custom-widgets-sheet' });

  const stage = h('div', { class: 'widget-stage' });
  const card = h('div', {
    class: `widget-card ${size} custom-widget-card`,
    ...(selected ? { style: `background:${selected.backgroundColor}` } : {}),
  });

  if (selected) {
    const resolved = customWidgetStore.resolvePreview(selected);
    const vb = parseSvgViewBox(resolved?.svg ?? '', resolved?.width ?? 170, resolved?.height ?? 170);
    const width = vb.width;
    const height = vb.height;
    const containerAspect = size === 'medium' ? 338 / 158 : 1;
    const fitRule = (width / height) >= containerAspect ? 'width:100%' : 'height:100%';
    const svgBox = h('div', { class: 'w-svg-box', style: `${fitRule};aspect-ratio:${width} / ${height}` });
    if (resolved?.svg) {
      svgBox.append(h('img', {
        class: 'w-svg-img',
        src: svgToDataUri(resolved.svg),
        alt: selected.name,
        draggable: false,
      }));
    } else {
      svgBox.append(h('p', { class: 'w-empty' }, 'Unable to render widget SVG'));
    }
    for (const hotspot of resolved?.hotspots ?? []) {
      const left = `${((hotspot.x - vb.minX) / width) * 100}%`;
      const top = `${((hotspot.y - vb.minY) / height) * 100}%`;
      const hw = `${(hotspot.width / width) * 100}%`;
      const hh = `${(hotspot.height / height) * 100}%`;
      svgBox.append(h('button', {
        type: 'button',
        class: 'w-hotspot',
        'data-focus-key': `hotspot:${selected.id}:${hotspot.id}`,
        style: `left:${left};top:${top};width:${hw};height:${hh}`,
        'aria-label': hotspot.label ?? hotspot.actionId,
        onclick: () => options.onAction(selected, hotspot),
      }));
    }
    card.append(svgBox);
  } else {
    card.append(h('p', { class: 'w-empty' }, 'Pick a template or ask AI to design a widget'));
  }
  stage.append(card);
  if (statusText) stage.append(h('p', { class: 'w-action-status', role: 'status' }, statusText));
  root.append(stage);

  if (selected) {
    root.append(
      h('div', { class: 'segment', role: 'group', 'aria-label': 'Preview size' },
        ...SIZES.map((item) => h('button', {
          type: 'button',
          'data-focus-key': `custom-size:${item.id}`,
          class: item.id === size ? 'on' : '',
          'aria-pressed': item.id === size ? 'true' : 'false',
          onclick: () => options.onSize(item.id),
        }, item.label))),
    );

    const isActive = selected.id === activeId;
    const linkedApp = selected.appId ? apps.find((a) => a.id === selected.appId) : undefined;
    const actionGroup = h('div', { class: 'group widget-actions-group' },
      h('button', {
        type: 'button',
        'data-focus-key': 'action:active',
        class: isActive ? 'row' : 'row accent',
        onclick: () => options.onSetActive(selected),
      },
      h('span', { class: 'row-title' }, isActive ? 'Active on Home Screen' : 'Use on Home Screen'),
      isActive ? icon('check', 'icon row-icon on') : icon('widget', 'icon row-icon')),
      h('button', {
        type: 'button',
        'data-focus-key': 'action:edit',
        class: 'row',
        onclick: () => options.onEdit(selected),
      },
      h('span', { class: 'row-title' }, 'Edit with AI'),
      icon('pencil', 'icon row-icon')),
      linkedApp
        ? h('button', {
            type: 'button',
            'data-focus-key': 'action:open-app',
            class: 'row',
            onclick: () => options.onOpenApp(linkedApp.id),
          },
          h('span', { class: 'row-title' }, `Open ${linkedApp.name}`),
          icon('chevron', 'icon row-icon'))
        : null,
      h('button', {
        type: 'button',
        'data-focus-key': 'action:delete',
        class: 'row danger',
        onclick: () => options.onDelete(selected),
      },
      h('span', { class: 'row-title' }, 'Delete Widget'),
      icon('trash', 'icon row-icon')),
    );
    root.append(h('div', { class: 'section-label' }, selected.name), actionGroup);
  }

  root.append(h('div', { class: 'section-label' }, `Your Widgets · ${widgets.length}`));
  const yourGroup = h('div', { class: 'group' });
  for (const w of widgets) {
    const isSelected = selected?.id === w.id;
    const isActive = w.id === activeId;
    const linked = w.appId ? apps.find((a) => a.id === w.appId) : undefined;
    const subParts = [w.size, `rev ${w.revision}`];
    if (linked) subParts.push(linked.name);
    if (isActive) subParts.push('Home Screen');
    yourGroup.append(h('button', {
      type: 'button',
      class: 'row',
      'data-focus-key': `select:${w.id}`,
      'aria-pressed': isSelected ? 'true' : 'false',
      onclick: () => options.onSelect(w.id),
    },
    h('span', { class: 'tile small', style: `--tile:${w.color}` }, w.emoji),
    h('div', { class: 'row-body' },
      h('span', { class: 'row-title' }, w.name),
      h('span', { class: 'row-sub' }, subParts.join(' · '))),
    isSelected ? icon('check', 'icon row-icon on') : h('span', { class: 'row-icon' })));
  }
  yourGroup.append(h('button', {
    type: 'button',
    'data-focus-key': 'action:new-widget',
    class: 'row accent',
    onclick: () => options.onEdit(null),
  },
  h('span', { class: 'tile small' }, icon('sparkles')),
  h('span', { class: 'row-title' }, 'Design a New Widget with AI'),
  icon('chevron', 'icon row-icon')));
  root.append(yourGroup);

  root.append(h('div', { class: 'section-label' }, 'Starter Templates'));
  const templateGroup = h('div', { class: 'group' });
  for (const tpl of STARTER_WIDGETS) {
    templateGroup.append(h('button', {
      type: 'button',
      'data-focus-key': `template:${tpl.key}`,
      class: 'row',
      onclick: () => options.onInstallTemplate(tpl),
    },
    h('span', { class: 'tile small', style: `--tile:${tpl.color}` }, tpl.emoji),
    h('div', { class: 'row-body' },
      h('span', { class: 'row-title' }, tpl.name),
      h('span', { class: 'row-sub' }, tpl.description)),
    h('span', { class: 'w-pill' }, 'Add')));
  }
  root.append(templateGroup);

  root.append(h('p', { class: 'group-footer' },
    'On iPhone, touch and hold your Home Screen, tap + → Forgr → Custom Widget, then long-press to Edit Widget. On Android, open your launcher’s Widgets picker and select Forgr Custom Widget.'));
  return root;
}
