import { App as CapApp } from '@capacitor/app';
import { NativeNavigation } from '@capgo/capacitor-native-navigation';
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { LocalNotifications } from '@capacitor/local-notifications';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { InAppBrowser } from '@capgo/capacitor-inappbrowser';
import { runAgent } from '../ai/agent';
import { buildInstructions } from '../ai/instructions';
import { session } from '../ai/session';
import type { ChatMessage } from '../ai/types';
import { AppBridge, clearLogs } from '../apps/bridge';
import { buildSrcdoc, measureSafeArea, syncSafeArea, type SafeArea } from '../apps/runtime';
import { cloud, memberName } from '../cloud/client';
import { appStore, type MiniAppMeta } from '../apps/store';
import { STARTER_APPS } from '../apps/templates';
import { APP_LINKS, PREF_KEYS } from '../config';
import { lifecycle } from '../lifecycle';
import '@capgo/capacitor-sheets';
import type { CapSheet } from '@capgo/capacitor-sheets';
import { Activity } from './activity';
import capgoSvg from '../assets/capgo.svg?raw';
import { renderMarkdown } from './markdown';
import { exportFile } from '../files';
import { Clipboard } from '@capacitor/clipboard';
import { questionCard, secretCard, type SecretSpec } from './cards';
import { deleteSecret, listSecrets, looksLikeSecret, normalizeSecretName, saveSecret } from '../secrets';
import { takeRequestLog } from '../ai/responses';
import { reportRun } from '../diag';
import { hasAiConsent, setAiConsent } from '../consent';
import { PinchDetector } from './gesture';
import { parseLink, type LinkAction } from '../links';
import { showOnboarding } from './onboarding';
import { h, icon } from './dom';
import { DEVICE, SECURE_STORE } from '../platform';
import { customWidgetStore, type CustomWidgetMeta } from '../widget/custom';
import { loadWidgetConfig, saveWidgetConfig, type WidgetSize } from '../widget/layout';
import { acknowledgeWidgetLaunch, peekWidgetLaunch, syncWidget } from '../widget/sync';
import { svgToDataUri, widgetHotspotSignature } from '../widget/validate';
import { buildCustomWidgetsSheet, buildWidgetSettings, buildWidgetsTabs } from './widget-sheet';
import { nativeNavigationState, supportsNativeSidebar } from './native-navigation-state';

const HOME_CHAT = 'home';

const SUGGESTIONS = [
  'A water tracker widget for my Home Screen',
  'A grocery list I can share with my partner',
  'A workout log with charts of my progress',
  'Explain compound interest with sliders I can play with',
];

interface Conversation {
  key: string;
  messages: ChatMessage[];
}

function haptic(style: ImpactStyle = ImpactStyle.Light): void {
  if (Capacitor.isNativePlatform()) void Haptics.impact({ style }).catch(() => undefined);
}

/** Success or error haptic for the result of a request, not for taps. */
function resultHaptic(type: NotificationType): void {
  if (Capacitor.isNativePlatform()) void Haptics.notification({ type }).catch(() => undefined);
}

/** The switcher is always dark, so its status bar needs light icons in light mode too. */
function statusBarOnDark(dark: boolean): void {
  if (!Capacitor.isNativePlatform()) return;
  void SystemBars.setStyle({ style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Default }).catch(() => undefined);
}

export class Shell {
  private home = h('main', { class: 'home' });
  private stage = h('section', { class: 'stage hidden' });
  private frame: HTMLIFrameElement | null = null;
  private bridge: AppBridge | null = null;
  private switcher = h('div', { class: 'switcher hidden' });
  private sheet = h('cap-sheet-content', { class: 'chat-sheet' });
  private bubble = h('button', { class: 'bubble hidden', 'aria-label': 'Open Forgr chat' }, icon('sparkles'));
  private modalLayer = h('div', { class: 'modal-layer hidden' });
  private modalCleanup: (() => void) | null = null;
  private toastEl = h('div', { class: 'toast off', role: 'status', 'aria-live': 'polite' });
  private pendingPresent = 0;
  private composerObserver = new ResizeObserver(([entry]) => {
    // The home grid keeps clear of the fixed composer, whose height grows with the text size.
    this.home.style.setProperty('--composer-h', `${entry.target.getBoundingClientRect().height}px`);
  });
  private toastTimer = 0;

  private currentAppId: string | null = null;
  private editingWidgetId: string | null = null;
  private editing = false;
  private conversation: Conversation = { key: HOME_CHAT, messages: [] };
  private running: AbortController | null = null;
  private pendingPrompt: string | null = null;
  private safe: SafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  private frameLoaded: Promise<void> = Promise.resolve();

  private messagesEl = h('div', { class: 'messages' });
  private input = h('textarea', { rows: 1, placeholder: 'Describe a tool or a change…', enterkeyhint: 'send' });
  private sendBtn = h('button', { class: 'send', 'aria-label': 'Send' }, icon('send'));
  private sheetTitle = h('div', { class: 'sheet-title' });
  private newChatBtn = h('button', { class: 'chip icon-only', 'aria-label': 'New chat' }, icon('compose'));
  private undoBtn = h('button', { class: 'chip', 'aria-label': 'Undo last change' }, 'Undo');

  /** Swappable for the scripted dev demo. */
  agent: typeof runAgent = runAgent;

  constructor(private readonly root: HTMLElement) {}

  private nativeNavigationReady = false;
  private nativeSidebarExpanded = supportsNativeSidebar({ width: window.innerWidth, height: window.innerHeight });
  private nativeNavigationKey = '';
  private nativeNavigationPending: Promise<void> = Promise.resolve();

  private async initNativeNavigation(): Promise<void> {
    if (Capacitor.getPlatform() !== 'ios' || !Capacitor.isPluginAvailable('NativeNavigation')) return;
    try {
      await NativeNavigation.addListener('tabSelect', ({ id }) => {
        if (id === 'home') this.goHome();
        else if (id === 'settings') this.showSettings();
        else if (id.startsWith('tool:')) {
          const appId = id.slice(5);
          if (appStore.get(appId) && appId !== this.currentAppId) void this.openApp(appId);
        }
      });
      await NativeNavigation.configure({ contentInsetMode: 'css' });
      await NativeNavigation.setNavbar({ hidden: true });
      this.nativeNavigationReady = true;
      this.renderHome();
    } catch {
      this.toast('Native navigation is unavailable. Use the tool grid to switch.');
    }
  }

  private syncNativeNavigation(): void {
    if (!this.nativeNavigationReady) return;
    const hidden = this.sheetOpen || !this.modalLayer.classList.contains('hidden')
      || !this.switcher.classList.contains('hidden') || document.body.classList.contains('onboarding-open');
    const state = nativeNavigationState(appStore.list(), this.currentAppId, hidden, this.nativeSidebarExpanded);
    const expanded = this.nativeSidebarExpanded;
    const key = JSON.stringify(state);
    if (key === this.nativeNavigationKey) return;
    this.nativeNavigationKey = key;
    this.nativeNavigationPending = this.nativeNavigationPending
      .then(async () => {
        await NativeNavigation.configure({ enabled: expanded, contentInsetMode: 'css' });
        await NativeNavigation.setTabbar(state);
      })
      .catch(() => {
        this.nativeNavigationKey = '';
        this.toast('Could not update native navigation.');
      });
  }

  async init(): Promise<void> {
    this.measureSafeArea();
    this.root.append(this.home, this.stage, this.switcher, this.bubble, this.buildChatSheet(), this.modalLayer, this.toastEl);
    this.buildSheet();
    this.setupBubble();
    window.addEventListener('resize', () => {
      const expanded = supportsNativeSidebar({ width: window.innerWidth, height: window.innerHeight });
      if (expanded !== this.nativeSidebarExpanded) {
        this.nativeSidebarExpanded = expanded;
        this.renderHome();
      }
      this.measureSafeArea();
      this.bubble.style.removeProperty('left');
      this.bubble.style.removeProperty('top');
      this.bubble.style.removeProperty('right');
      this.bubble.style.removeProperty('bottom');
    });
    new PinchDetector(document, (dir) => {
      if (dir === 'in') this.openSwitcher();
      else if (dir === 'out') this.closeSwitcher();
    });

    await Promise.all([session.restore(), appStore.load(), customWidgetStore.load()]);
    await this.seed();
    appStore.onChange(() => {
      this.renderHome();
      if (!this.switcher.classList.contains('hidden')) this.renderSwitcher();
      void syncWidget(appStore.list());
    });
    customWidgetStore.onChange(() => this.renderHome());
    session.onChange(() => this.renderHome());
    this.renderHome();
    // The "New app" chat starts with its suggestions, even before any conversation exists.
    await this.loadConversation(HOME_CHAT);

    // Tell the open mini app when Forgr leaves or returns to the screen.
    lifecycle.onChange((active) => {
      this.frame?.contentWindow?.postMessage({ __mapp: 'event', name: active ? 'app.resume' : 'app.pause', payload: { at: Date.now() } }, '*');
      if (active) void this.openFromWidget();
    });
    void syncWidget(appStore.list());
    void this.openFromWidget().finally(() => {
      void customWidgetStore.syncAll();
    });

    if (Capacitor.isNativePlatform()) {
      // The widget intent fires this when Forgr is already on screen. Resume does not.
      window.addEventListener('forgr-widget-open', () => { void this.openFromWidget(); });
      window.setInterval(() => {
        if (document.visibilityState === 'visible') void this.openFromWidget();
      }, 1500);
      void CapacitorUpdater.notifyAppReady().catch(() => undefined);
      void LocalNotifications.addListener('localNotificationActionPerformed', (event) => {
        const appId = (event.notification.extra as { appId?: string } | undefined)?.appId;
        if (appId && appStore.get(appId)) void this.openApp(appId);
      });
      void CapApp.addListener('appUrlOpen', ({ url }) => this.handleLink(url));
      void CapApp.getLaunchUrl().then((launch) => launch?.url && this.handleLink(launch.url)).catch(() => undefined);
      // Android back: close the top layer first; at the root, leave like any app.
      void CapApp.addListener('backButton', () => {
        if (document.body.classList.contains('onboarding-open')) return;
        if (!this.modalLayer.classList.contains('hidden')) this.closeTopModal();
        else if (!this.switcher.classList.contains('hidden')) this.closeSwitcher();
        else if (this.sheetOpen) this.collapseSheet();
        else if (this.currentAppId) this.openSwitcher();
        else void CapApp.minimizeApp().catch(() => undefined);
      });
    }

    if (!localStorage.getItem(PREF_KEYS.onboarded)) this.showOnboarding();
    await this.initNativeNavigation();
  }

  // ---------------------------------------------------------------- setup

  private measureSafeArea(): void {
    this.safe = measureSafeArea();
  }

  private async seed(): Promise<void> {
    if (localStorage.getItem(PREF_KEYS.seeded)) return;
    if (!appStore.list().length) {
      for (const starter of [...STARTER_APPS].reverse()) await appStore.create(starter);
    }
    localStorage.setItem(PREF_KEYS.seeded, '1');
  }

  // ---------------------------------------------------------------- home

  private renderHome(): void {
    this.syncNativeNavigation();
    const apps = appStore.list();
    const email = session.credentials?.email;
    const widgetsBtn = h('button', {
      type: 'button',
      class: 'header-icon-btn',
      'aria-label': 'Widgets',
      onclick: () => this.showWidget('custom'),
    }, icon('widget'));
    const avatar = h('button', { class: 'avatar', 'aria-label': 'Account and settings', onclick: () => this.showSettings() },
      email ? email[0].toUpperCase() : icon('person'));
    const headerActions = h('div', { class: 'home-actions' }, widgetsBtn, avatar);

    const grid = h('div', { class: 'grid' });
    for (const app of apps) grid.append(this.appIcon(app));
    grid.append(h('button', { class: 'app-icon new', 'aria-label': 'New app', onclick: () => this.openChat(null) },
      h('span', { class: 'tile' }, icon('plus')),
      h('span', { class: 'label' }, 'New Tool')));

    const widgets = customWidgetStore.list();
    const activeWidgetId = customWidgetStore.getActiveId();
    const widgetsSection = widgets.length
      ? h('section', { class: 'home-widgets', 'aria-label': 'Custom widgets' },
          h('div', { class: 'home-widgets-head' },
            h('span', { class: 'section-label' }, 'Widgets'),
            h('button', { type: 'button', class: 'home-widgets-all', onclick: () => this.showWidget('custom') }, 'Manage')),
          h('div', { class: 'home-widgets-strip' },
            ...widgets.map((widget) => this.homeWidgetCard(widget, widget.id === activeWidgetId))))
      : null;

    this.home.replaceChildren(
      h('header', { class: 'home-header' },
        h('h1', { class: 'large-title' }, 'Forgr'),
        headerActions),
      grid,
      widgetsSection ?? '',
      apps.length < 4
        ? h('p', { class: 'footnote home-note' }, apps.length
          ? this.nativeNavigationReady && this.nativeSidebarExpanded ? 'Switch tools with the native sidebar. Hold a tool for options.'
            : 'Tap to open, hold for options. In any tool, pinch with three fingers to come back.'
          : 'Describe a tool below and it appears here.')
        : '',
      h('div', { class: 'composer-bar' },
        h('button', { class: 'composer-pill', onclick: () => this.openChat(null) },
          icon('sparkles'), h('span', {}, 'Describe a new tool or widget'))),
    );
    this.composerObserver.disconnect();
    const composer = this.home.querySelector('.composer-bar');
    if (composer) this.composerObserver.observe(composer);
  }

  private homeWidgetCard(widget: CustomWidgetMeta, active: boolean): HTMLElement {
    const resolved = customWidgetStore.resolvePreview(widget);
    const thumb = h('div', { class: 'home-widget-thumb', style: `background:${widget.backgroundColor}` },
      resolved?.svg
        ? h('img', { class: 'home-widget-img', src: svgToDataUri(resolved.svg), alt: '', draggable: false })
        : h('span', { class: 'home-widget-emoji' }, widget.emoji));
    return h('button', {
      type: 'button',
      class: `home-widget-card${active ? ' active' : ''}`,
      'aria-label': `${widget.name} widget`,
      onclick: () => this.showWidget('custom', widget.id),
    },
    thumb,
    h('span', { class: 'home-widget-meta' },
      active ? h('span', { class: 'home-widget-dot', 'aria-hidden': 'true' }) : null,
      h('span', { class: 'home-widget-name' }, widget.name)));
  }

  private appIcon(app: MiniAppMeta): HTMLElement {
    let timer = 0;
    let longPressed = false;
    const el = h('button', { class: 'app-icon' },
      h('span', { class: 'tile', style: `--tile:${app.color}` }, app.emoji),
      h('span', { class: 'label' }, app.name));
    el.addEventListener('touchstart', () => {
      longPressed = false;
      timer = window.setTimeout(() => {
        longPressed = true;
        haptic(ImpactStyle.Medium);
        this.showAppActions(app);
      }, 480);
    }, { passive: true });
    const cancel = () => window.clearTimeout(timer);
    el.addEventListener('touchend', cancel);
    el.addEventListener('touchmove', cancel, { passive: true });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!longPressed) this.showAppActions(app);
    });
    el.addEventListener('click', () => {
      if (longPressed) return;
      void this.openApp(app.id);
    });
    return el;
  }

  private showAppActions(app: MiniAppMeta): void {
    const linkedWidget = customWidgetStore.forApp(app.id)[0];
    this.showModal((close) => [
      h('div', { class: 'group' },
        h('div', { class: 'action-head' },
          h('span', { class: 'tile small', style: `--tile:${app.color}` }, app.emoji),
          h('div', { class: 'action-text' }, h('strong', {}, app.name), h('span', { class: 'footnote' }, app.description || 'Your app'))),
        h('button', { class: 'row', onclick: () => { close(); void this.openApp(app.id); } }, h('span', { class: 'row-title' }, 'Open'), icon('chevron', 'icon row-icon')),
        h('button', { class: 'row', onclick: () => { close(); void this.openApp(app.id).then(() => this.openChat(app.id)); } }, h('span', { class: 'row-title' }, 'Edit with AI'), icon('pencil', 'icon row-icon')),
        h('button', { class: 'row', onclick: () => {
          close();
          if (linkedWidget) {
            this.showWidget('custom', linkedWidget.id);
          } else {
            void this.openApp(app.id).then(() => this.openChat(app.id, 'Design an interactive Home Screen widget for this tool that syncs with its data.'));
          }
        } }, h('span', { class: 'row-title' }, linkedWidget ? 'View Custom Widget' : 'Create Custom Widget'), icon('widget', 'icon row-icon')),
        h('button', { class: 'row danger', onclick: () => { close(); this.confirmDelete(app); } }, h('span', { class: 'row-title' }, 'Delete Tool'), icon('trash', 'icon row-icon'))),
      h('div', { class: 'group' }, h('button', { class: 'row center strong', onclick: close }, 'Cancel')),
    ], 'action');
  }

  private confirmDelete(app: MiniAppMeta): void {
    this.showModal((close) => [
      h('div', { class: 'group' },
        h('div', { class: 'action-message' },
          h('strong', {}, `Delete ${app.name}?`),
          h('span', { class: 'footnote' }, `The tool and its data are removed from this ${DEVICE}. This cannot be undone.`)),
        h('button', { class: 'row center danger', onclick: async () => {
          try {
            await customWidgetStore.unlinkApp(app.id);
          } catch (error) {
            this.toast(error instanceof Error ? error.message : 'Could not unlink widget');
            return;
          }
          close();
          if (this.currentAppId === app.id) this.goHome();
          await appStore.delete(app.id);
        } }, 'Delete Tool')),
      h('div', { class: 'group' }, h('button', { class: 'row center strong', onclick: close }, 'Cancel')),
    ], 'action');
  }

  // ---------------------------------------------------------------- running apps

  async openApp(id: string): Promise<void> {
    const app = appStore.require(id);
    this.closeSwitcher(true);

    if (this.running && this.conversation.key === HOME_CHAT) {
      // A new app was created from home: the conversation now belongs to it.
      this.conversation.key = id;
      await appStore.writeChat(HOME_CHAT, []);
    }
    this.currentAppId = id;
    this.editingWidgetId = null;
    // Each app keeps its own conversation in its folder: show it when the app opens.
    if (!this.running && this.conversation.key !== id) await this.loadConversation(id);
    this.mountFrame(app, await appStore.readHtml(id));
    this.home.classList.add('hidden');
    this.stage.classList.remove('hidden');
    this.updateChrome();
    await this.frameLoaded;
  }

  private stopSafeArea: (() => void) | null = null;

  private mountFrame(app: MiniAppMeta, html: string): void {
    this.bridge?.dispose();
    this.stopSafeArea?.();
    this.frame?.remove();
    clearLogs(app.id);
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    const frame = h('iframe', {
      class: 'app-frame',
      title: app.name,
      sandbox: 'allow-scripts allow-forms allow-modals allow-popups allow-downloads',
      allow: 'camera; microphone; geolocation; clipboard-read; clipboard-write; fullscreen',
    });
    this.frameLoaded = new Promise((resolve) => {
      frame.addEventListener('load', () => resolve(), { once: true });
      window.setTimeout(resolve, 4000);
    });
    frame.srcdoc = buildSrcdoc(app, html, this.safe, dark);
    this.bridge = new AppBridge(frame, app, {
      goHome: () => this.goHome(),
      openEditor: (prompt) => this.openChat(app.id, prompt),
      openSwitcher: () => this.openSwitcher(),
      requestSecret: (spec) => this.secretSheet({
        name: spec.name,
        label: spec.label,
        kind: spec.kind,
        username: spec.username,
        help: `${spec.appName} needs this.`,
        destination: `in the ${SECURE_STORE}`,
      }),
    });
    this.frame = frame;
    this.stopSafeArea = syncSafeArea(frame);
    this.stage.replaceChildren(frame);
  }

  private async reloadCurrent(): Promise<void> {
    if (!this.currentAppId) return;
    const app = appStore.require(this.currentAppId);
    this.mountFrame(app, await appStore.readHtml(app.id));
    await this.frameLoaded;
  }

  goHome(): void {
    this.closeSwitcher(true);
    this.stopSafeArea?.();
    this.stopSafeArea = null;
    this.bridge?.dispose();
    this.bridge = null;
    this.frame?.remove();
    this.frame = null;
    this.currentAppId = null;
    this.editingWidgetId = null;
    this.editing = false;
    this.stage.classList.add('hidden');
    this.home.classList.remove('hidden');
    if (!this.running) {
      this.collapseSheet();
      void this.loadConversation(HOME_CHAT);
    }
    this.updateChrome();
  }

  // ---------------------------------------------------------------- links


  private pendingLink: LinkAction | null = null;

  /** mapp://… and https://<site>/l/… links from other apps, ChatGPT, QR codes. */
  private handleLink(url: string): void {
    const link = parseLink(url);
    if (!link) return;
    void this.runLink(link);
  }

  private async runLink(link: LinkAction): Promise<void> {
    if (document.body.classList.contains('onboarding-open')) {
      this.pendingLink = link;
      return;
    }
    const needsAccount = link.action === 'build' || link.action === 'join' || (link.action === 'edit' && link.prompt);
    if (needsAccount && !session.signedIn) {
      this.pendingLink = link;
      this.showSignIn();
      return;
    }
    switch (link.action) {
      case 'home':
        this.dismissPresentedSheet();
        this.goHome();
        return;
      case 'join':
        await this.joinSpace(link.code);
        return;
      case 'open':
      case 'edit': {
        const wanted = link.app.toLowerCase();
        const app = appStore.list().find((a) => a.id === link.app || a.name.toLowerCase() === wanted);
        if (!app) {
          if (link.action === 'open' && link.widget) {
            await customWidgetStore.reconcileFromNative(link.widget).catch(() => undefined);
            if (customWidgetStore.get(link.widget)) {
              this.dismissPresentedSheet();
              this.showWidget('custom', link.widget);
              return;
            }
          }
          this.toast(`No tool called "${link.app}"`);
          return;
        }
        if (link.action === 'open' && link.widget) {
          await customWidgetStore.reconcileFromNative(link.widget).catch(() => undefined);
        }
        this.dismissPresentedSheet();
        if (link.action === 'open' && link.widget && this.currentAppId === app.id && this.bridge) {
          void this.bridge.flushWidgetEvents();
        } else {
          await this.openApp(app.id);
        }
        // Edits from a link are only prefilled: the user reviews and sends.
        if (link.action === 'edit') this.openChat(app.id, link.prompt);
        return;
      }
      case 'widget': {
        await customWidgetStore.reconcileFromNative(link.id).catch(() => undefined);
        if (link.id && !customWidgetStore.get(link.id)) {
          this.toast('Widget not found');
          return;
        }
        this.dismissPresentedSheet();
        this.showWidget('custom', link.id);
        return;
      }
      case 'build': {
        if (this.running) {
          this.toast('Finish the current request first');
          return;
        }
        this.goHome();
        this.openChat(null);
        await this.loadConversation(HOME_CHAT);
        const prompt = link.name ? `${link.prompt}\n\nName the tool "${link.name}".` : link.prompt;
        this.input.value = '';
        void this.run(prompt, false, true);
        return;
      }
    }
  }

  private async joinSpace(code: string): Promise<void> {
    try {
      const space = await cloud.joinSpace(code, memberName());
      this.goHome();
      this.toast(`Joined ${space.name}`);
      this.openChat(null, `Build me a tool for the shared space "${space.name}" (${space.spaceId})`);
    } catch (error) {
      this.toast(error instanceof Error ? error.message : 'Could not join');
    }
  }

  // ---------------------------------------------------------------- switcher

  openSwitcher(): void {
    if (!this.switcher.classList.contains('hidden')) return;
    if (document.body.classList.contains('onboarding-open')) return;
    haptic(ImpactStyle.Medium);
    this.input.blur();
    this.renderSwitcher();
    this.switcher.classList.remove('hidden');
    this.stage.classList.add('shrunk');
    this.sheet.classList.add('behind');
    this.bubble.classList.add('behind');
    statusBarOnDark(true);
    this.syncNativeNavigation();
  }

  closeSwitcher(instant = false): void {
    if (this.switcher.classList.contains('hidden')) return;
    if (!instant) haptic();
    this.switcher.classList.add('hidden');
    this.stage.classList.remove('shrunk');
    this.sheet.classList.remove('behind');
    this.bubble.classList.remove('behind');
    statusBarOnDark(false);
    this.syncNativeNavigation();
  }

  private renderSwitcher(): void {
    const current = this.currentAppId ? appStore.get(this.currentAppId) : undefined;
    const others = appStore.list().filter((a) => a.id !== current?.id);
    const actions = h('div', { class: 'switch-actions' },
      h('button', { class: 'switch-btn', onclick: () => this.goHome() }, icon('home'), h('span', {}, 'Home')),
      current
        ? h('button', { class: 'switch-btn accent', onclick: () => { this.closeSwitcher(); this.openChat(current.id); } }, icon('pencil'), h('span', {}, 'Edit'))
        : h('button', { class: 'switch-btn accent', onclick: () => { this.closeSwitcher(); this.openChat(null); } }, icon('plus'), h('span', {}, 'New Tool')),
      current
        ? h('button', { class: 'switch-btn', onclick: () => this.closeSwitcher() }, icon('back'), h('span', {}, 'Back'))
        : null,
    );
    const strip = h('div', { class: 'switch-strip' });
    for (const app of others) {
      strip.append(h('button', { class: 'app-icon', onclick: () => void this.openApp(app.id) },
        h('span', { class: 'tile', style: `--tile:${app.color}` }, app.emoji),
        h('span', { class: 'label' }, app.name)));
    }
    strip.append(h('button', { class: 'app-icon new', onclick: () => { this.goHome(); this.openChat(null); } },
      h('span', { class: 'tile' }, icon('plus')), h('span', { class: 'label' }, 'New Tool')));

    this.switcher.replaceChildren(
      h('div', { class: 'switch-backdrop', onclick: () => current ? this.closeSwitcher() : undefined }),
      h('div', { class: 'switch-top' }, h('div', { class: 'switch-name' }, current ? current.name : 'Forgr')),
      h('div', { class: 'switch-bottom' },
        actions,
        others.length ? h('div', { class: 'switch-label' }, 'Other Tools') : null,
        strip),
    );
    this.stage.onclick = () => {
      if (this.stage.classList.contains('shrunk')) this.closeSwitcher();
    };
  }

  // ---------------------------------------------------------------- chat

  private buildSheet(): void {
    this.input.addEventListener('input', () => this.autosize());
    this.sendBtn.classList.add('idle');
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !Capacitor.isNativePlatform()) {
        e.preventDefault();
        this.submit();
      }
    });
    this.sendBtn.addEventListener('click', () => {
      if (this.running) this.running.abort();
      else this.submit();
    });
    this.newChatBtn.addEventListener('click', () => void this.newChat());
    this.undoBtn.addEventListener('click', async () => {
      if (!this.currentAppId || this.running) return;
      if (await appStore.undo(this.currentAppId)) {
        haptic();
        await this.reloadCurrent();
        this.toast('Reverted the last change');
      }
    });
    this.sheet.append(
      document.createElement('cap-sheet-handle'),
      h('header', { class: 'sheet-head' },
        h('div', { class: 'head-side' }, this.newChatBtn, this.undoBtn),
        this.sheetTitle,
        h('div', { class: 'head-side end' },
          h('button', { class: 'chip icon-only', 'aria-label': 'Hide chat', onclick: () => this.collapseSheet() }, icon('chevronDown')),
          h('button', { class: 'chip strong', onclick: () => this.finishEditing() }, 'Done'))),
      this.messagesEl,
      h('div', { class: 'composer' }, h('div', { class: 'field' }, this.input, this.sendBtn)),
    );
  }

  private setupBubble(): void {
    let dragging = false;
    let sx = 0;
    let sy = 0;
    let ox = 0;
    let oy = 0;
    this.bubble.addEventListener('touchstart', (e) => {
      this.measureSafeArea();
      const t = e.touches[0];
      const rect = this.bubble.getBoundingClientRect();
      sx = t.clientX;
      sy = t.clientY;
      ox = rect.left;
      oy = rect.top;
      dragging = false;
    }, { passive: true });
    this.bubble.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (!dragging && Math.hypot(t.clientX - sx, t.clientY - sy) < 8) return;
      dragging = true;
      e.preventDefault();
      const x = Math.min(window.innerWidth - this.safe.right - 64, Math.max(this.safe.left + 8, ox + t.clientX - sx));
      const y = Math.min(window.innerHeight - this.safe.bottom - 64, Math.max(this.safe.top + 8, oy + t.clientY - sy));
      this.bubble.style.left = `${x}px`;
      this.bubble.style.top = `${y}px`;
      this.bubble.style.right = 'auto';
      this.bubble.style.bottom = 'auto';
    }, { passive: false });
    this.bubble.addEventListener('touchend', () => {
      if (!dragging) return;
      // Snap to the nearest side like a native floating button.
      const rect = this.bubble.getBoundingClientRect();
      const left = rect.left + rect.width / 2 < window.innerWidth / 2
        ? this.safe.left + 12 : window.innerWidth - this.safe.right - rect.width - 12;
      this.bubble.style.left = `${left}px`;
    });
    this.bubble.addEventListener('click', () => {
      if (dragging) { dragging = false; return; }
      this.openChat(this.currentAppId);
    });
  }

  openChat(appId: string | null, prompt?: string, widgetId: string | null = null): void {
    if (appId && appId !== this.currentAppId) return;
    this.editing = appId !== null;
    this.editingWidgetId = appId ? null : widgetId;
    const key = appId ?? HOME_CHAT;
    if (this.conversation.key !== key && !this.running) void this.loadConversation(key);
    else if (!this.conversation.messages.length && !this.running) this.renderMessages();
    this.sheet.classList.toggle('full', !appId);
    this.sheetOpen = true;
    this.syncChatSheet();
    this.updateChrome();
    if (prompt !== undefined) {
      this.input.value = prompt;
      this.autosize();
    }
    if (!Capacitor.isNativePlatform() || !appId) window.setTimeout(() => this.input.focus(), 250);
  }

  /** Clears the current conversation; the app's code and data are kept. */
  private async newChat(): Promise<void> {
    if (this.running) {
      this.toast('Stop the current request first');
      return;
    }
    const key = this.conversation.key;
    await appStore.clearChat(key);
    this.conversation = { key, messages: [] };
    this.renderMessages();
    this.input.value = '';
    this.autosize();
    haptic();
    window.setTimeout(() => this.input.focus(), 100);
  }

  private collapseSheet(): void {
    this.input.blur();
    this.sheetOpen = false;
    this.syncChatSheet();
    this.updateChrome();
  }

  private sheetOpen = false;

  /** Animation state of the chat sheet, from cap-sheet-travel-status-change. */
  private chatTravel = 'idle';

  /**
   * Brings the chat sheet to the wanted state (sheetOpen). Calls made while it
   * is animating are ignored or queued by the library, so act only when idle;
   * the travel-status listener calls this again when the animation ends.
   */
  private syncChatSheet(): void {
    if (this.chatTravel !== 'idle') return;
    if (this.sheetOpen && !this.chatSheet.presented) this.chatSheet.present();
    else if (!this.sheetOpen && this.chatSheet.presented) this.chatSheet.dismiss();
  }

  private chatSheet = document.createElement('cap-sheet') as CapSheet;

  /**
   * The chat lives in a Capgo Sheets bottom sheet: drag the handle down to
   * hide it. It is not modal, so the app above stays usable while editing.
   */
  private buildChatSheet(): HTMLElement {
    const sheet = this.chatSheet;
    sheet.setAttribute('content-placement', 'bottom');
    sheet.setAttribute('inert-outside', 'false');
    sheet.setAttribute('close-on-outside-click', 'false');
    sheet.setAttribute('focus-trap', 'false');
    sheet.setAttribute('safe-area', 'none');
    const view = document.createElement('cap-sheet-view');
    view.classList.add('chat-view');
    const content = this.sheet;
    view.append(content);
    const portal = document.createElement('cap-sheet-portal');
    portal.append(view);
    sheet.append(portal);
    sheet.addEventListener('cap-sheet-presented-change', (event) => {
      const { presented, source } = (event as CustomEvent<{ presented: boolean; source: string }>).detail;
      if (!presented && source !== 'programmatic') {
        // Swiped down: same as tapping Hide.
        this.sheetOpen = false;
        this.input.blur();
        this.updateChrome();
      }
    });
    sheet.addEventListener('cap-sheet-travel-status-change', (event) => {
      this.chatTravel = (event as CustomEvent<{ status: string }>).detail.status;
      if (this.chatTravel === 'idle') window.setTimeout(() => this.syncChatSheet(), 0);
    });
    return sheet;
  }

  private finishEditing(): void {
    this.editing = false;
    this.collapseSheet();
  }

  private updateChrome(): void {
    this.syncNativeNavigation();
    const widget = this.editingWidgetId ? customWidgetStore.get(this.editingWidgetId) : undefined;
    const app = !widget && this.currentAppId ? appStore.get(this.currentAppId) : undefined;
    this.sheetTitle.replaceChildren(widget ? widget.name : app ? app.name : 'New Tool');
    this.undoBtn.classList.toggle('hidden', !app);
    const sheetOpen = this.sheetOpen;
    this.bubble.classList.toggle('hidden', !(app && this.editing && !sheetOpen));
    this.bubble.classList.toggle('busy', this.running !== null);
    this.stage.classList.toggle('with-sheet', Boolean(app) && sheetOpen);
  }

  private async loadConversation(key: string): Promise<void> {
    const messages = await appStore.readChat(key);
    this.conversation = { key, messages };
    this.renderMessages();
    const job = this.running ? null : await appStore.readJob(key);
    if (job && this.conversation.key === key) this.showInterrupted(job.prompt);
  }

  /** A run stopped by iOS (app killed or suspended too long): offer to continue it. */
  private showInterrupted(prompt: string): void {
    this.messagesEl.append(h('div', { class: 'error-block' },
      h('p', {}, 'This request was interrupted when Forgr left the screen.'),
      h('button', { class: 'retry', onclick: () => { if (!this.running) void this.run(prompt, true); } }, icon('undo'), 'Continue')));
    this.scrollMessages();
  }

  private renderMessages(): void {
    this.messagesEl.replaceChildren();
    if (!this.conversation.messages.length) {
      const widget = this.editingWidgetId ? customWidgetStore.get(this.editingWidgetId) : undefined;
      const app = !widget && this.currentAppId ? appStore.get(this.currentAppId) : undefined;
      const ideas = app
        ? ['Make it prettier', 'Add a dark theme', 'Add a reminder notification', 'Fix anything broken']
        : widget
          ? ['Add another button', 'Change the colors', 'Show more live details', 'Make it larger']
          : SUGGESTIONS;
      const lead = app
        ? `What should change in ${app.name}?`
        : widget
          ? `What should change in ${widget.name}?`
          : 'Describe the tool or widget you want. Forgr makes it for you.';
      this.messagesEl.append(
        h('div', { class: 'empty-chat' },
          h('p', { class: 'empty-lead' }, lead),
          h('div', { class: 'section-label' }, app || widget ? 'Try' : 'Ideas'),
          h('div', { class: 'group ideas' }, ...ideas.map((idea) =>
            h('button', { class: 'row idea', onclick: () => { this.input.value = idea; this.submit(); } },
              h('span', { class: 'row-title' }, idea), icon('chevron', 'icon row-icon'))))));
      return;
    }
    for (const m of this.conversation.messages) {
      const el = m.card ? this.appCard(m.card) : m.widgetCard ? this.widgetCard(m.widgetCard) : this.bubbleFor(m.role, m.content);
      // Only new messages slide in; reopening a chat shows history instantly.
      el.classList.add('restored');
      this.messagesEl.append(el);
    }
    this.scrollMessages();
  }

  private widgetCard(card: NonNullable<ChatMessage['widgetCard']>): HTMLElement {
    const widget = customWidgetStore.get(card.widgetId);
    if (!widget) {
      return h('div', { class: 'app-card gone' }, h('span', { class: 'app-card-sub' }, 'This widget was deleted.'));
    }
    const sub = card.kind === 'created' ? `New widget · ${widget.size}` : `Updated widget · rev ${card.revision}`;
    const open = h('button', { class: 'app-card-open' }, 'Preview');
    open.addEventListener('click', () => {
      this.collapseSheet();
      this.showWidget('custom', widget.id);
    });
    const resolved = customWidgetStore.resolvePreview(widget);
    return h('div', { class: 'app-card' },
      resolved?.svg
        ? h('span', { class: 'widget-card-chip', style: `background:${widget.backgroundColor}` },
            h('img', { src: svgToDataUri(resolved.svg), alt: '', draggable: false }))
        : h('span', { class: 'tile app-card-icon', style: `--tile:${widget.color}` }, widget.emoji),
      h('div', { class: 'app-card-text' },
        h('strong', {}, widget.name),
        h('span', { class: 'app-card-sub' }, sub)),
      h('div', { class: 'app-card-actions' }, open));
  }

  /** Card for an app the builder created or updated: Open it, or Undo the update. */
  private appCard(card: NonNullable<ChatMessage['card']>): HTMLElement {
    const app = appStore.get(card.appId);
    if (!app) {
      return h('div', { class: 'app-card gone' }, h('span', { class: 'app-card-sub' }, 'This app was deleted.'));
    }
    const sub = card.kind === 'created' ? `New tool · version ${card.version}` : `Updated · version ${card.version}`;
    const open = h('button', { class: 'app-card-open' }, 'Open');
    open.addEventListener('click', async () => {
      if (this.currentAppId !== app.id) await this.openApp(app.id);
      this.editing = true;
      this.collapseSheet();
    });
    const actions: HTMLElement[] = [open];
    if (card.kind === 'updated' && card.version === app.version && card.version > 1) {
      const undo = h('button', { class: 'app-card-undo' }, 'Undo');
      undo.addEventListener('click', async () => {
        if (this.running) return;
        if (await appStore.undo(app.id)) {
          haptic();
          if (this.currentAppId === app.id) await this.reloadCurrent();
          undo.remove();
          this.toast(`Reverted ${app.name}`);
        }
      });
      actions.unshift(undo);
    }
    return h('div', { class: 'app-card' },
      h('span', { class: 'tile app-card-icon', style: `--tile:${app.color}` }, app.emoji),
      h('div', { class: 'app-card-text' },
        h('strong', {}, app.name),
        h('span', { class: 'app-card-sub' }, sub)),
      h('div', { class: 'app-card-actions' }, ...actions));
  }

  private bubbleFor(role: ChatMessage['role'], text: string): HTMLElement {
    const bubble = h('div', { class: `msg ${role}` });
    this.setMessageText(bubble, role, text);
    return bubble;
  }

  /** User text stays plain; assistant replies render as safe Markdown. */
  private setMessageText(bubble: HTMLElement, role: ChatMessage['role'], text: string): void {
    bubble.dataset.raw = text;
    if (role === 'user') {
      bubble.textContent = text;
      return;
    }
    bubble.classList.add('md');
    bubble.replaceChildren(renderMarkdown(text, this.markdownActions));
  }

  private readonly markdownActions = {
    openLink: (url: string) => {
      if (url.startsWith('mapp:')) this.handleLink(url);
      else if (Capacitor.isNativePlatform()) void InAppBrowser.open({ url });
      else window.open(url, '_blank', 'noopener');
    },
    copy: (text: string) => {
      void Clipboard.write({ string: text });
      haptic();
    },
    saveFile: (filename: string, text: string) => {
      void exportFile({ filename, text }).catch((e) => this.toast(e instanceof Error ? e.message : String(e)));
    },
  };

  private scrollMessages(): void {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private autosize(): void {
    this.sendBtn.classList.toggle('idle', !this.input.value.trim());
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(this.input.scrollHeight, 140)}px`;
  }

  private submit(): void {
    const text = this.input.value.trim();
    if (!text || this.running) return;
    if (!session.signedIn) {
      this.pendingPrompt = text;
      this.showSignIn();
      return;
    }
    const secret = looksLikeSecret(text);
    if (secret) {
      this.offerSecureSave(text, secret.suggestedName, secret.value);
      return;
    }
    this.input.value = '';
    this.autosize();
    void this.run(text);
  }

  /** The message looks like a key or password: keep it out of the chat. */
  private offerSecureSave(text: string, suggestedName: string, value: string): void {
    this.input.blur();
    this.showModal((close) => {
      const name = h('input', { class: 'card-input', value: suggestedName, autocapitalize: 'characters', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'done' });
      return [
        h('h2', {}, 'This looks like a secret'),
        h('p', { class: 'muted' }, 'Keys and passwords should not go in the chat. Save it securely and your tools can use it without the AI ever seeing it.'),
        h('label', { class: 'field-label' }, 'Save as', name),
        h('button', { class: 'btn mono', onclick: async () => {
          const secretName = normalizeSecretName(name.value) || suggestedName;
          await saveSecret({ name: secretName, label: secretName, kind: 'api_key' }, value);
          close();
          this.input.value = `I saved ${secretName} securely. Use it where it is needed.`;
          this.autosize();
          this.toast(`Saved ${secretName}`);
        } }, 'Save securely'),
        h('button', { class: 'btn plain', onclick: () => {
          close();
          this.input.value = '';
          this.autosize();
          void this.run(text);
        } }, 'Send anyway'),
      ];
    });
  }

  /** Secure entry sheet shown over a running mini app (mapp.secrets.request). */
  private secretSheet(spec: SecretSpec): Promise<{ saved: boolean }> {
    return new Promise((resolve) => {
      let settled = false;
      this.showModal((close) => {
        const card = secretCard(spec, (value, username) => saveSecret({ name: spec.name, label: spec.label, kind: spec.kind, username }, value));
        void card.done.then((saved) => {
          settled = true;
          resolve({ saved });
          window.setTimeout(close, saved ? 700 : 0);
        });
        return [card.el];
      });
      // Closing the sheet by tapping outside counts as skip.
      const observer = new MutationObserver(() => {
        if (this.modalLayer.classList.contains('hidden')) {
          observer.disconnect();
          if (!settled) resolve({ saved: false });
        }
      });
      observer.observe(this.modalLayer, { attributes: true, attributeFilter: ['class'] });
    });
  }

  private async run(text: string, retry = false, fromLink = false): Promise<void> {
    if (!hasAiConsent() && !(await this.askAiConsent())) {
      if (!retry) {
        this.input.value = text;
        this.autosize();
      }
      return;
    }
    const conversation = this.conversation;
    if (!conversation.messages.length) this.messagesEl.replaceChildren();
    // Continue from the last finished step when an earlier run was interrupted.
    const saved = retry ? await appStore.readJob(conversation.key) : null;
    if (saved?.restricted) fromLink = true;
    const restricted = fromLink
      ? {
          createdIds: new Set<string>(saved?.createdAppIds ?? []),
          createdWidgetIds: new Set<string>(saved?.createdWidgetIds ?? []),
        }
      : undefined;
    const job = { prompt: text, key: conversation.key };
    if (retry) {
      // Drop the failed answer; the user message stays as the prompt.
      if (conversation.messages.at(-1)?.role === 'assistant') conversation.messages.pop();
      this.messagesEl.querySelector('.error-block:last-of-type')?.remove();
    } else {
      conversation.messages.push({ role: 'user', content: text });
      this.messagesEl.append(this.bubbleFor('user', text));
      // Saved now so the request survives iOS killing Forgr mid-run.
      await appStore.writeChat(conversation.key, conversation.messages);
      await appStore.writeJob(conversation.key, {
        prompt: text,
        input: [],
        answer: '',
        savedAt: Date.now(),
        restricted: fromLink,
        ...(restricted ? {
          createdAppIds: [...restricted.createdIds],
          createdWidgetIds: [...restricted.createdWidgetIds],
        } : {}),
      });
      if (fromLink) {
        this.messagesEl.append(h('div', { class: 'msg assistant note' }, 'Started from a link. This request can only create a new tool or widget.'));
      }
    }
    const activity = new Activity();
    takeRequestLog();
    const runStartedAt = Date.now();
    let outcome: 'ok' | 'empty' | 'error' | 'stopped' = 'error';
    let errorText: string | undefined;
    let answerChars = 0;
    let toolsRan = 0;
    let lastToolArgs: Record<string, unknown> = {};
    const changedApps = new Map<string, 'created' | 'updated'>();
    const changedWidgets = new Map<string, 'created' | 'updated'>();
    // Answers and errors go right after the timeline, like ChatGPT's thought block.
    const status = h('div', { class: 'status-anchor' });
    let ok = false;
    let reply = h('div', { class: 'msg assistant streaming' });
    this.messagesEl.append(activity.el, status);
    this.scrollMessages();

    const controller = new AbortController();
    this.running = controller;
    this.sendBtn.replaceChildren(icon('stop'));
    this.sendBtn.classList.add('stop');
    this.sendBtn.setAttribute('aria-label', 'Stop');
    this.updateChrome();

    const current = this.currentAppId ? appStore.get(this.currentAppId) : undefined;
    const currentWidget = !current && this.editingWidgetId ? customWidgetStore.get(this.editingWidgetId) : undefined;
    const allApps = appStore.list();
    const allWidgets = customWidgetStore.list();
    const promptApps = restricted
      ? allApps.filter((a) => restricted.createdIds.has(a.id))
      : allApps;
    const promptWidgets = restricted
      ? allWidgets.filter((w) => restricted.createdWidgetIds.has(w.id))
      : current
        ? allWidgets.filter((w) => w.appId === current.id)
        : allWidgets;
    const scopedCurrent = restricted && current && !restricted.createdIds.has(current.id) ? undefined : current;
    const scopedWidget = restricted && currentWidget && !restricted.createdWidgetIds.has(currentWidget.id)
      ? undefined
      : currentWidget;
    try {
      const answer = await this.agent(
        conversation.messages,
        buildInstructions(scopedCurrent, promptApps, promptWidgets, scopedWidget),
        {
          openApp: async (id) => {
            if (this.currentAppId === id && this.frame) await this.reloadCurrent();
            else await this.openApp(id);
            this.editing = true;
            this.updateChrome();
          },
          openWidget: async (id, explicit = false) => {
            if (!this.currentAppId) {
              this.editingWidgetId = id;
              this.updateChrome();
            }
            if (explicit || !this.sheetOpen) this.showWidget('custom', id);
          },
          settle: () => new Promise((r) => window.setTimeout(r, 1200)),
          ...(restricted ? { restricted } : {}),
          requestSecret: async (spec) => {
            activity.step(`Waiting for ${spec.label}`);
            const card = secretCard({
              ...spec,
              destination: spec.target === 'cloud' ? 'in your Forgr Cloud' : `in the ${SECURE_STORE}`,
            }, async (value, username) => {
              if (spec.target === 'cloud') await cloud.call('PUT', `/v1/secrets/${spec.name}`, { value });
              else await saveSecret({ name: spec.name, label: spec.label, kind: spec.kind, username: username ?? spec.username }, value);
            });
            this.messagesEl.insertBefore(card.el, status);
            this.scrollMessages();
            const saved = await card.done;
            conversation.messages.push({ role: 'assistant', content: `Asked for ${spec.label} (${spec.name}): ${saved ? 'saved securely' : 'skipped'}.` });
            return { saved };
          },
          askUser: async (q) => {
            activity.step('Waiting for your answer');
            const card = questionCard(q);
            this.messagesEl.insertBefore(card.el, status);
            this.scrollMessages();
            haptic();
            const answer = await card.done;
            conversation.messages.push({ role: 'assistant', content: q.question }, { role: 'user', content: answer ?? '(skipped)' });
            void appStore.writeChat(conversation.key, conversation.messages);
            return answer;
          },
        },
        {
          onDelta: (delta) => {
            if (!reply.isConnected) {
              activity.step('Writing the reply');
              this.messagesEl.insertBefore(reply, status);
            }
            // Re-render Markdown at most once per frame while streaming.
            reply.dataset.raw = (reply.dataset.raw ?? '') + delta;
            if (!reply.dataset.pending) {
              reply.dataset.pending = '1';
              const target = reply;
              requestAnimationFrame(() => {
                delete target.dataset.pending;
                this.setMessageText(target, 'assistant', target.dataset.raw ?? '');
                this.scrollMessages();
              });
            }
          },
          onToolStart: (name, args) => {
            lastToolArgs = args;
            activity.step(toolLabel(name, args));
            if (reply.isConnected) {
              // Text before a tool call is its own message; later text gets a fresh bubble.
              reply.classList.remove('streaming');
              reply = h('div', { class: 'msg assistant streaming' });
            }
            this.scrollMessages();
          },
          onToolProgress: (name, chars) => {
            const what = name === 'create_app' || name === 'write_app' ? 'Writing the tool' : name === 'edit_app' ? 'Writing changes' : name === 'deploy_function' ? 'Writing the function' : 'Preparing';
            activity.update(`${what}${chars > 1024 ? ` · ${(chars / 1024).toFixed(1)} KB` : '…'}`);
          },
          onPhase: (phase, detail) => {
            if (phase === 'connecting') activity.step('Connecting to ChatGPT');
            else if (phase === 'waiting') activity.step('Thinking');
            else if (phase === 'connected-buffered') activity.step('ChatGPT is working (this build shows the result when it is done)');
            else if (phase === 'tool_begin') activity.step(beginLabel(detail ?? ''));
          },
          onReasoning: (delta) => {
            activity.think(delta);
            this.scrollMessages();
          },
          onPaused: () => {
            activity.step('Paused while Forgr is in the background');
          },
          onCheckpoint: (input, answer) => {
            if (job.key !== conversation.key) {
              void appStore.clearJob(job.key);
              job.key = conversation.key;
            }
            void appStore.writeJob(job.key, {
              prompt: job.prompt,
              input,
              answer,
              savedAt: Date.now(),
              restricted: fromLink,
              ...(restricted ? {
                createdAppIds: [...restricted.createdIds],
                createdWidgetIds: [...restricted.createdWidgetIds],
              } : {}),
            });
          },
          onRetry: () => {
            reply.remove();
            reply = h('div', { class: 'msg assistant streaming' });
            activity.step('Connection dropped, retrying');
          },
          onToolEnd: (name, ok, detail) => {
            toolsRan++;
            if (!ok) return;
            if (['create_widget', 'update_widget'].includes(name)) {
              let wid = String(lastToolArgs.id ?? '');
              if (name === 'create_widget') wid = /"id":"([^"]+)"/.exec(detail)?.[1] ?? wid;
              if (!wid) return;
              const kind = name === 'create_widget' || changedWidgets.get(wid) === 'created' ? 'created' : 'updated';
              changedWidgets.set(wid, kind);
              return;
            }
            if (!['create_app', 'write_app', 'edit_app', 'update_app_info'].includes(name)) return;
            let id = String(lastToolArgs.id ?? '');
            if (name === 'create_app') id = /"id":"([^"]+)"/.exec(detail)?.[1] ?? id;
            if (!id) return;
            const kind = name === 'create_app' || changedApps.get(id) === 'created' ? 'created' : 'updated';
            changedApps.set(id, kind);
          },
        },
        controller.signal,
        saved?.input.length ? { input: saved.input, answer: saved.answer } : undefined,
      );
      void appStore.clearJob(job.key);
      ok = true;
      answerChars = answer.length;
      outcome = answer.trim() || toolsRan ? 'ok' : 'empty';
      if (outcome === 'empty') {
        // ChatGPT ended without text or any app change: say so instead of silently stopping.
        conversation.messages.push({ role: 'assistant', content: 'Error: ChatGPT finished without replying.' });
        this.messagesEl.insertBefore(h('div', { class: 'error-block' },
          h('p', {}, 'ChatGPT finished without replying. This was reported so we can fix it.'),
          h('button', { class: 'retry', onclick: () => { if (!this.running) void this.run(text, true, fromLink); } }, icon('undo'), 'Try again')), status);
        resultHaptic(NotificationType.Error);
        return;
      }
      conversation.messages.push({ role: 'assistant', content: answer || 'Done.' });
      if (!this.messagesEl.querySelector('.msg.assistant') && answer) {
        this.messagesEl.insertBefore(this.bubbleFor('assistant', answer), status);
      }
      // One card per app the run created or changed, to open it (or undo).
      for (const [appId, kind] of changedApps) {
        const app = appStore.get(appId);
        if (!app) continue;
        const card = { appId, version: app.version, kind };
        conversation.messages.push({ role: 'assistant', content: `${kind === 'created' ? 'Created' : 'Updated'} tool "${app.name}" (version ${app.version}).`, card });
        this.messagesEl.insertBefore(this.appCard(card), status);
      }
      for (const [widgetId, kind] of changedWidgets) {
        const widget = customWidgetStore.get(widgetId);
        if (!widget) continue;
        const widgetCard = { widgetId, revision: widget.revision, kind };
        conversation.messages.push({ role: 'assistant', content: `${kind === 'created' ? 'Created' : 'Updated'} widget "${widget.name}" (rev ${widget.revision}).`, widgetCard });
        this.messagesEl.insertBefore(this.widgetCard(widgetCard), status);
      }
      resultHaptic(NotificationType.Success);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome = message === 'Stopped' ? 'stopped' : 'error';
      errorText = message.slice(0, 500);
      conversation.messages.push({ role: 'assistant', content: message === 'Stopped' ? 'Stopped.' : `Error: ${message}` });
      if (message === 'Stopped') {
        void appStore.clearJob(job.key);
        this.messagesEl.insertBefore(h('div', { class: 'msg assistant note' }, 'Stopped.'), status);
      } else {
        this.messagesEl.insertBefore(h('div', { class: 'error-block' },
          h('p', {}, friendlyError(message)),
          h('button', { class: 'retry', onclick: () => { if (!this.running) void this.run(text, true, fromLink); } }, icon('undo'), 'Try again')), status);
        resultHaptic(NotificationType.Error);
      }
    } finally {
      reply.classList.remove('streaming');
      activity.finish(ok);
      void reportRun({ outcome, error: errorText, answerChars, ms: Date.now() - runStartedAt, requests: takeRequestLog() });
      status.remove();
      this.running = null;
      this.sendBtn.replaceChildren(icon('send'));
      this.sendBtn.classList.remove('stop');
      this.sendBtn.setAttribute('aria-label', 'Send');
      await appStore.writeChat(conversation.key, conversation.messages);
      this.updateChrome();
      this.scrollMessages();
    }
  }

  // ---------------------------------------------------------------- modals

  private runModalCleanup(): void {
    const cleanup = this.modalCleanup;
    this.modalCleanup = null;
    cleanup?.();
  }

  /**
   * Modal sheets use Capgo Sheets: drag down (or tap outside) to dismiss,
   * safe areas and keyboard handled by the library.
   */
  private showModal(build: (close: () => void) => Array<Node | null>, variant: 'sheet' | 'action' = 'sheet'): void {
    cancelAnimationFrame(this.pendingPresent);
    this.runModalCleanup();
    this.modalLayer.replaceChildren();
    const sheet = document.createElement('cap-sheet') as CapSheet;
    sheet.setAttribute('content-placement', 'bottom');
    if (variant === 'action') {
      sheet.setAttribute('detached', '');
      sheet.setAttribute('bottom-inset', '0.5em');
    }
    const close = () => sheet.dismiss();
    const content = document.createElement('cap-sheet-content');
    content.className = `modal ${variant}`;
    content.setAttribute('role', 'dialog');
    content.setAttribute('aria-modal', 'true');
    if (variant === 'sheet') content.append(document.createElement('cap-sheet-handle'));
    content.append(...build(close).filter((n): n is Node => n !== null));
    const view = document.createElement('cap-sheet-view');
    view.append(document.createElement('cap-sheet-backdrop'), content);
    const portal = document.createElement('cap-sheet-portal');
    portal.append(view);
    sheet.append(portal);
    sheet.addEventListener('cap-sheet-presented-change', (event) => {
      if ((event as CustomEvent<{ presented: boolean }>).detail.presented) return;
      // Let the dismiss animation finish before removing it.
      window.setTimeout(() => {
        if (this.modalLayer.contains(sheet)) {
          this.runModalCleanup();
          this.modalLayer.replaceChildren();
          this.modalLayer.classList.add('hidden');
          this.syncNativeNavigation();
        }
        portal.remove();
      }, 400);
    });
    this.modalLayer.append(sheet);
    this.modalLayer.classList.remove('hidden');
    this.syncNativeNavigation();
    this.pendingPresent = requestAnimationFrame(() => {
      this.pendingPresent = 0;
      sheet.present();
    });
  }

  /** Asks once before anything goes to the AI (App Review 5.1.2(i)). Resolves true when allowed. */
  private askAiConsent(): Promise<boolean> {
    this.input.blur();
    return new Promise((resolve) => {
      let settled = false;
      const settle = (allowed: boolean) => {
        if (settled) return;
        settled = true;
        setAiConsent(allowed);
        resolve(allowed);
      };
      this.showModal((close) => [
        h('div', { class: 'signin consent' },
          icon('logo', 'modal-logo'),
          h('h2', {}, 'Your data stays on your phone'),
          h('p', { class: 'secondary-text' }, 'Your tools, chats and files are stored only on this device. Forgr has no account and we do not receive your chats or your data.'),
          h('p', { class: 'secondary-text' }, 'When you send a message, it goes straight from your phone to OpenAI with your own ChatGPT account, with no server in between. With your permission, OpenAI receives:'),
          h('ul', { class: 'consent-list' },
            h('li', {}, 'Your messages and the photos or files you attach'),
            h('li', {}, 'The code, errors, and linked custom widget details (names, descriptions, linked tools) you are working on'),
            h('li', {}, 'What your tools ask the AI when they use it')),
          h('p', { class: 'secondary-text' }, `Saved keys and passwords are never sent. OpenAI handles this data under its privacy policy. If a tool you make uses cloud storage or sharing, only that tool's shared data is kept on Forgr Cloud.`),
          h('button', { class: 'btn mono', onclick: () => { settle(true); close(); } }, 'Allow'),
          h('button', { class: 'btn plain', onclick: () => { settle(false); close(); } }, 'Not Now'),
          h('p', { class: 'footnote center' },
            h('a', { href: APP_LINKS.openaiPrivacy, onclick: (e: Event) => { e.preventDefault(); openInSafari(APP_LINKS.openaiPrivacy); } }, 'OpenAI Privacy Policy'),
            ' · ',
            h('a', { href: APP_LINKS.privacy, onclick: (e: Event) => { e.preventDefault(); openInSafari(APP_LINKS.privacy); } }, 'Forgr Privacy Policy'))),
      ]);
      // Dismissing the sheet counts as Not Now.
      const observer = new MutationObserver(() => {
        if (this.modalLayer.classList.contains('hidden')) {
          observer.disconnect();
          settle(false);
        }
      });
      observer.observe(this.modalLayer, { attributes: true, attributeFilter: ['class'] });
    });
  }

  private showSignIn(): void {
    this.input.blur();
    if (!hasAiConsent()) {
      void this.askAiConsent().then((allowed) => {
        if (allowed) this.showSignIn();
      });
      return;
    }
    this.showModal((close) => {
      const error = h('p', { class: 'error-text hidden' });
      const btn = h('button', { class: 'btn mono' }, 'Continue with ChatGPT');
      btn.addEventListener('click', async () => {
        btn.setAttribute('disabled', '');
        btn.textContent = 'Opening ChatGPT…';
        error.classList.add('hidden');
        try {
          await session.signIn();
          close();
          this.toast(`Signed in as ${session.credentials?.email ?? 'ChatGPT user'}`);
          if (this.pendingLink) {
            const link = this.pendingLink;
            this.pendingLink = null;
            void this.runLink(link);
          } else if (this.pendingPrompt) {
            const text = this.pendingPrompt;
            this.pendingPrompt = null;
            this.input.value = '';
            this.autosize();
            void this.run(text);
          }
        } catch (e) {
          error.textContent = e instanceof Error ? e.message : String(e);
          error.classList.remove('hidden');
          btn.removeAttribute('disabled');
          btn.textContent = 'Continue with ChatGPT';
        }
      });
      return [
        h('div', { class: 'signin' },
          icon('logo', 'modal-logo'),
          h('h2', {}, 'Connect ChatGPT'),
          h('p', { class: 'secondary-text' }, 'Forgr uses your own ChatGPT plan. Sign in with your ChatGPT email, Google, Apple or Microsoft account. No Forgr account.'),
          btn,
          error,
          h('button', { class: 'btn plain', onclick: close }, 'Not Now'),
          h('p', { class: 'footnote center' }, 'Made by Capgo. Not affiliated with OpenAI.')),
      ];
    });
  }

  private showSettings(): void {
    this.showModal((close) => {
      const version = h('p', { class: 'about-version' }, `Version ${__APP_VERSION__}`);
      if (Capacitor.isNativePlatform()) {
        void CapacitorUpdater.current().then((c) => {
          // The built-in bundle reports the native version as its "version"; its id is what tells it apart.
          const builtin = c.bundle.id === 'builtin';
          version.textContent = builtin ? `Version ${c.native}` : `Version ${c.native} · update ${c.bundle.version}`;
        }).catch(() => undefined);
      }
      const open = (url: string) => {
        if (Capacitor.isNativePlatform()) void InAppBrowser.open({ url });
        else window.open(url, '_blank', 'noopener');
      };
      const email = session.credentials?.email;
      const link = (label: string, url: string) =>
        h('button', { class: 'row', onclick: () => open(url) }, h('span', { class: 'row-title' }, label), icon('external', 'icon row-icon'));
      return [
        h('header', { class: 'modal-nav' },
          h('span', {}),
          h('h2', {}, 'Settings'),
          h('button', { class: 'text-btn strong', onclick: close }, 'Done')),
        h('div', { class: 'group' },
          h('div', { class: 'row account' },
            h('div', { class: 'avatar big' }, email ? email[0].toUpperCase() : icon('person')),
            h('div', { class: 'row-body' },
              h('span', { class: 'row-title' }, email ?? 'Not connected'),
              h('span', { class: 'row-sub' }, email ? 'ChatGPT account' : 'Connect ChatGPT to make tools'))),
          email
            ? h('button', { class: 'row danger', onclick: async () => { await session.signOut(); await cloud.signOut(); close(); this.toast('Signed out'); } }, h('span', { class: 'row-title' }, 'Sign Out'))
            : h('button', { class: 'row accent', onclick: () => { close(); this.showSignIn(); } }, h('span', { class: 'row-title' }, 'Connect ChatGPT'))),
        h('div', { class: 'section-label' }, 'AI Data Sharing'),
        h('div', { class: 'group' },
          hasAiConsent()
            ? h('button', { class: 'row danger', onclick: () => { setAiConsent(false); close(); this.toast('AI data sharing turned off'); } },
              h('div', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Stop Sharing with OpenAI'), h('span', { class: 'row-sub' }, 'Allowed: messages, tool code, widget metadata and tool AI requests go to OpenAI')))
            : h('button', { class: 'row accent', onclick: () => { close(); void this.askAiConsent(); } },
              h('div', { class: 'row-body' }, h('span', { class: 'row-title' }, 'Review AI Data Sharing'), h('span', { class: 'row-sub' }, 'Off: nothing is sent to the AI')))),
        h('p', { class: 'group-footer' }, 'Your tools, chats and files stay on this phone. We do not receive them.'),
        h('div', { class: 'section-label' }, 'Secrets'),
        h('div', { class: 'group' },
          ...(listSecrets().length
            ? listSecrets().map((sec) => h('div', { class: 'row' },
              icon('lock', 'icon row-icon'),
              h('div', { class: 'row-body' }, h('span', { class: 'row-title' }, sec.label), h('span', { class: 'row-sub' }, sec.name + (sec.username ? ` · ${sec.username}` : ''))),
              h('button', { class: 'text-btn danger', 'aria-label': `Delete ${sec.name}`, onclick: async () => { await deleteSecret(sec.name); close(); this.toast(`Deleted ${sec.name}`); } }, 'Delete')))
            : [h('div', { class: 'row' }, h('span', { class: 'row-sub' }, 'No saved keys or passwords yet.'))])),
        h('p', { class: 'group-footer' }, `Stored in the ${SECURE_STORE}. The AI never sees them; your tools use them when they call their service.`),
        h('div', { class: 'section-label' }, 'Home Screen'),
        h('div', { class: 'group' },
          h('button', { class: 'row', onclick: () => { close(); this.showWidget('custom'); } },
            icon('sparkles', 'icon'),
            h('div', { class: 'row-body' },
              h('span', { class: 'row-title' }, 'Custom Widgets'),
              h('span', { class: 'row-sub' }, (() => {
                const count = customWidgetStore.list().length;
                return count ? `${count} custom widget${count === 1 ? '' : 's'}` : 'Design interactive Home Screen widgets';
              })())),
            icon('chevron', 'icon row-icon')),
          h('button', { class: 'row', onclick: () => { close(); this.showWidget('launcher'); } },
            icon('widget', 'icon'),
            h('div', { class: 'row-body' },
              h('span', { class: 'row-title' }, 'Quick Launch'),
              h('span', { class: 'row-sub' }, 'Pin tools on a Home Screen widget')),
            icon('chevron', 'icon row-icon'))),
        h('div', { class: 'section-label' }, 'Gestures'),
        h('div', { class: 'group' },
          h('button', { class: 'row', onclick: () => { close(); this.showOnboarding(); } }, h('span', { class: 'row-title' }, 'Show the Tour Again'), icon('chevron', 'icon row-icon'))),
        h('p', { class: 'group-footer' }, 'In any tool, pinch with three fingers to open the switcher: Home, Edit, or another tool. Spread three fingers to go back.'),
        h('div', { class: 'section-label' }, 'Live updates'),
        h('div', { class: 'group' },
          h('div', { class: 'row' },
            h('span', { class: 'row-sub' }, LIVE_UPDATES_DISCLOSURE))),
        h('div', { class: 'section-label' }, 'About'),
        h('div', { class: 'group' },
          link('Privacy Policy', APP_LINKS.privacy),
          link('Terms of Use', APP_LINKS.terms),
          link('Support', APP_LINKS.support)),
        h('div', { class: 'about' },
          icon('logo', 'about-icon'),
          version,
          h('p', { class: 'about-author' }, 'Made by ',
            h('a', { href: AUTHOR_URL, onclick: (e: Event) => { e.preventDefault(); openInSafari(AUTHOR_URL); } }, 'Martin Donadieu')),
          h('p', { class: 'about-note' }, 'Built with Capacitor and Capgo.'),
          h('button', { class: 'capgo-pill', onclick: () => openInSafari(CAPGO_URL) }, capgoLogo(), 'By Capgo')),
      ];
    });
  }

  /** Home Screen widgets: Custom Interactive Widgets and Quick Launch. */
  showWidget(tab: 'custom' | 'launcher' = 'custom', selectedWidgetId?: string): void {
    let activeTab = tab;
    let launcherSize: WidgetSize = 'medium';
    let selectedId = selectedWidgetId ?? customWidgetStore.getActiveId();
    let customSize: WidgetSize = (selectedId ? customWidgetStore.get(selectedId)?.size : undefined) ?? 'medium';
    let statusText: string | null = null;
    let timerId = 0;
    let lastHotspotSignature = '';

    void customWidgetStore.reconcileFromNative().then((changed) => {
      if (changed.length && body.isConnected) paint();
    });

    const body = h('div', {});
    const tabsWrap = h('div', {});
    let renderedTab: 'custom' | 'launcher' | null = null;
    let closeModal = () => undefined;

    const refreshPreviewImage = () => {
      if (activeTab !== 'custom') return;
      const widgets = customWidgetStore.list();
      const selected = (selectedId ? widgets.find((w) => w.id === selectedId) : undefined) ?? widgets[0];
      if (!selected) return;
      const resolved = customWidgetStore.resolvePreview(selected);
      if (widgetHotspotSignature(resolved) !== lastHotspotSignature) {
        paint();
        return;
      }
      const img = body.querySelector<HTMLImageElement>('.w-svg-img');
      if (img && resolved?.svg) {
        img.src = svgToDataUri(resolved.svg);
        return;
      }
      paint();
    };

    const syncTimer = (widgets: CustomWidgetMeta[]) => {
      window.clearInterval(timerId);
      timerId = 0;
      if (activeTab !== 'custom') return;
      const selected = (selectedId ? widgets.find((w) => w.id === selectedId) : undefined) ?? widgets[0];
      const hasRunningTimer = Boolean(selected && Object.values(selected.timers).some((t) => t.status === 'running'));
      if (!hasRunningTimer) return;
      timerId = window.setInterval(() => {
        if (!body.isConnected || this.modalLayer.classList.contains('hidden')) {
          window.clearInterval(timerId);
          timerId = 0;
          return;
        }
        refreshPreviewImage();
      }, 1000);
    };

    const paint = () => {
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const focusContainer = activeEl && tabsWrap.contains(activeEl)
        ? tabsWrap
        : activeEl && body.contains(activeEl)
          ? body
          : null;
      const focusKey = focusContainer
        ? activeEl?.closest<HTMLElement>('[data-focus-key]')?.dataset.focusKey ?? null
        : null;

      if (renderedTab !== activeTab) {
        renderedTab = activeTab;
        tabsWrap.replaceChildren(buildWidgetsTabs(activeTab, (next) => {
          activeTab = next;
          paint();
        }));
      }

      if (activeTab === 'launcher') {
        syncTimer([]);
        body.replaceChildren(buildWidgetSettings({
          apps: appStore.list(),
          config: loadWidgetConfig(),
          size: launcherSize,
          onSize: (next) => {
            launcherSize = next;
            paint();
          },
          onConfig: (config, notice) => {
            saveWidgetConfig(config);
            void syncWidget(appStore.list());
            if (notice) this.toast(notice);
            paint();
          },
        }));
      } else {
        const widgets = customWidgetStore.list();
        if (selectedId && !widgets.some((w) => w.id === selectedId)) {
          selectedId = widgets[0]?.id ?? null;
        } else if (!selectedId && widgets.length) {
          selectedId = customWidgetStore.getActiveId() ?? widgets[0].id;
        }
        const selectedWidget = (selectedId ? widgets.find((w) => w.id === selectedId) : undefined) ?? widgets[0];
        lastHotspotSignature = selectedWidget ? widgetHotspotSignature(customWidgetStore.resolvePreview(selectedWidget)) : '';
        syncTimer(widgets);

        body.replaceChildren(buildCustomWidgetsSheet({
          widgets,
          selectedId,
          activeId: customWidgetStore.getActiveId(),
          size: customSize,
          apps: appStore.list(),
          statusText,
          onSelect: (id) => {
            selectedId = id;
            customSize = customWidgetStore.get(id)?.size ?? 'medium';
            statusText = null;
            paint();
          },
          onSize: (next) => {
            customSize = next;
            paint();
          },
          onAction: async (widget, hotspot) => {
            const actionWidgetId = widget.id;
            if (hotspot.role === 'link') {
              let actionOk = false;
              if (widget.definition.actions?.some(action => action.id === hotspot.actionId)) {
                try {
                  await customWidgetStore.performAction(widget.id, hotspot.actionId, hotspot.id, hotspot.payload);
                  actionOk = true;
                } catch (error) {
                  this.toast(error instanceof Error ? error.message : 'Action failed');
                }
              }
              if (widget.appId && appStore.get(widget.appId)) {
                closeModal();
                if (this.currentAppId === widget.appId && this.bridge) {
                  void this.bridge.flushWidgetEvents();
                } else {
                  await this.openApp(widget.appId);
                }
                return;
              }
              if (selectedId === actionWidgetId) {
                statusText = actionOk ? `Triggered "${hotspot.label ?? hotspot.actionId}"` : null;
                paint();
              }
              return;
            }
            try {
              const res = await customWidgetStore.performAction(widget.id, hotspot.actionId, hotspot.id, hotspot.payload);
              haptic();
              if (selectedId === actionWidgetId) {
                statusText = `Ran "${hotspot.label ?? hotspot.actionId}" · rev ${res.widget.revision}`;
              }
              paint();
            } catch (error) {
              this.toast(error instanceof Error ? error.message : 'Action failed');
            }
          },
          onSetActive: async (widget) => {
            const targetWidgetId = widget.id;
            try {
              await customWidgetStore.setActive(targetWidgetId);
              haptic();
              if (selectedId === targetWidgetId) {
                statusText = 'Set as active Home Screen widget';
              }
              paint();
            } catch (error) {
              if (selectedId === targetWidgetId) {
                statusText = null;
              }
              this.toast(error instanceof Error ? error.message : 'Could not set active widget');
              paint();
            }
          },
          onEdit: (widget) => {
            if (this.running) {
              this.toast('Finish the current request first');
              return;
            }
            closeModal();
            if (this.currentAppId) this.goHome();
            if (widget) this.openChat(null, '', widget.id);
            else this.openChat(null, 'Build a custom Home Screen widget for ', null);
          },
          onOpenApp: (appId) => {
            closeModal();
            if (appStore.get(appId)) void this.openApp(appId);
          },
          onDelete: async (widget) => {
            try {
              await customWidgetStore.delete(widget.id);
              selectedId = customWidgetStore.getActiveId();
              customSize = (selectedId ? customWidgetStore.get(selectedId)?.size : undefined) ?? 'medium';
              statusText = null;
              this.toast(`Deleted ${widget.name}`);
              paint();
            } catch (error) {
              this.toast(error instanceof Error ? error.message : 'Could not delete widget');
              paint();
            }
          },
          onInstallTemplate: async (tpl) => {
            try {
              const created = await customWidgetStore.create({
                name: tpl.name,
                emoji: tpl.emoji,
                color: tpl.color,
                description: tpl.description,
                size: tpl.size,
                backgroundColor: tpl.backgroundColor,
                definition: tpl.definition,
                state: tpl.state,
                origin: 'template',
                activate: false,
              });
              selectedId = created.id;
              customSize = created.size;
              try {
                await customWidgetStore.setActive(created.id);
                statusText = `Added ${created.name}`;
                haptic();
              } catch (activationError) {
                statusText = `Added ${created.name} (not active yet — tap Use on Home Screen to retry)`;
                this.toast(activationError instanceof Error ? activationError.message : 'Widget added, but could not activate yet');
              }
              paint();
            } catch (error) {
              this.toast(error instanceof Error ? error.message : 'Could not add widget');
              paint();
            }
          },
        }));
      }

      if (focusKey) {
        const scope = focusContainer === tabsWrap ? tabsWrap : body;
        const nextTarget = Array.from(scope.querySelectorAll<HTMLElement>('[data-focus-key]'))
          .find((el) => el.dataset.focusKey === focusKey);
        nextTarget?.focus({ preventScroll: true });
      }
    };

    const unsubStore = customWidgetStore.onChange(() => {
      if (!body.isConnected || this.modalLayer.classList.contains('hidden')) return;
      paint();
    });

    this.showModal((close) => {
      const cleanupThisModal = () => {
        window.clearInterval(timerId);
        timerId = 0;
        unsubStore();
        if (this.modalCleanup === cleanupThisModal) {
          this.modalCleanup = null;
        }
      };
      closeModal = () => {
        cleanupThisModal();
        close();
      };
      this.modalCleanup = cleanupThisModal;
      paint();
      return [
        h('header', { class: 'modal-nav' },
          h('span', {}),
          h('h2', {}, 'Widgets'),
          h('button', { class: 'text-btn strong', onclick: closeModal }, 'Done')),
        tabsWrap,
        body,
      ];
    });
  }

  private widgetLaunching = false;

  private dismissPresentedSheet(): void {
    const sheet = this.modalLayer.querySelector('cap-sheet') as CapSheet | null;
    if (!sheet) return;
    this.runModalCleanup();
    sheet.dismiss();
    this.modalLayer.classList.add('hidden');
    this.syncNativeNavigation();
  }

  /** Opens the tool or custom widget asked for, and reconciles Home Screen widget changes. */
  private async openFromWidget(): Promise<boolean> {
    if (this.widgetLaunching) return false;
    this.widgetLaunching = true;
    try {
      const launch = await peekWidgetLaunch();
      if (!launch || document.body.classList.contains('onboarding-open')) {
        await customWidgetStore.reconcileFromNative().catch(() => undefined);
        void this.bridge?.flushWidgetEvents();
        return false;
      }
      await acknowledgeWidgetLaunch(launch.messageIds);
      await customWidgetStore.reconcileFromNative(launch.widgetId).catch(() => undefined);
      void this.bridge?.flushWidgetEvents();
      this.dismissPresentedSheet();
      if (!launch.appId) {
        if (launch.widgetId && customWidgetStore.get(launch.widgetId)) {
          this.showWidget('custom', launch.widgetId);
        } else if (this.currentAppId) {
          this.goHome();
        }
        return true;
      }
      if (appStore.get(launch.appId)) {
        if (this.currentAppId !== launch.appId) await this.openApp(launch.appId);
        else void this.bridge?.flushWidgetEvents();
      } else if (launch.widgetId && customWidgetStore.get(launch.widgetId)) {
        this.showWidget('custom', launch.widgetId);
      }
      return true;
    } finally {
      this.widgetLaunching = false;
    }
  }

  private showOnboarding(): void {
    void showOnboarding(this.root).then(async (connect) => {
      localStorage.setItem(PREF_KEYS.onboarded, '1');
      this.syncNativeNavigation();
      const queued = this.pendingLink;
      this.pendingLink = null;
      const opened = await this.openFromWidget();
      if (queued) await this.runLink(queued);
      if (!opened && !queued && connect && !session.signedIn) this.showSignIn();
    });
    this.syncNativeNavigation();
  }

  private toast(text: string): void {
    // A new toast replaces the old one and gets its full time on screen.
    window.clearTimeout(this.toastTimer);
    this.toastEl.textContent = text;
    this.toastEl.classList.remove('off');
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('off');
      // Clear after the fade so a stale message is not left for screen readers.
      this.toastTimer = window.setTimeout(() => { this.toastEl.textContent = ''; }, 300);
    }, 2200);
  }

  /** Android back on a modal: cancel it if it has not been presented yet, else dismiss it. */
  private closeTopModal(): void {
    if (this.pendingPresent) {
      cancelAnimationFrame(this.pendingPresent);
      this.pendingPresent = 0;
      this.runModalCleanup();
      this.modalLayer.replaceChildren();
      this.modalLayer.classList.add('hidden');
      this.syncNativeNavigation();
      return;
    }
    (this.modalLayer.querySelector('cap-sheet') as CapSheet | null)?.dismiss();
  }
}

function toolLabel(name: string, args: Record<string, unknown>): string {
  const appName = (id: unknown) => appStore.get(String(id))?.name ?? 'the tool';
  switch (name) {
    case 'create_app': return `Installing ${String(args.name ?? 'your tool')} and checking it runs`;
    case 'edit_app': return `Applying ${Array.isArray(args.edits) ? args.edits.length : ''} changes to ${appName(args.id)}`.replace('  ', ' ');
    case 'write_app': return `Replacing ${appName(args.id)} and checking it runs`;
    case 'read_app': return `Reading the code of ${appName(args.id)}`;
    case 'open_app': return `Opening ${appName(args.id)}`;
    case 'get_app_logs': return 'Checking the tool for errors';
    case 'update_app_info': return 'Updating the icon and name';
    case 'list_apps': return 'Looking at your tools';
    case 'read_skill': return `Reading Capgo skill: ${String(args.name ?? '')}`;
    case 'list_skills': return 'Checking Capgo skills';
    case 'list_widgets': return 'Looking at your widgets';
    case 'read_widget': return `Reading widget ${customWidgetStore.get(String(args.id))?.name ?? ''}`.trim();
    case 'create_widget': return `Creating widget ${String(args.name ?? '')}`.trim();
    case 'update_widget': return `Updating widget ${customWidgetStore.get(String(args.id))?.name ?? ''}`.trim();
    case 'open_widget': return 'Opening widget preview';
    case 'list_cloud': return 'Looking at your cloud';
    case 'deploy_function': return `Deploying server function ${String(args.name ?? '')}`;
    case 'set_secret': return `Saving secret ${String(args.name ?? '')}`;
    case 'join_space': return 'Joining the shared space';
    default: return 'Working';
  }
}

function friendlyError(message: string): string {
  if (/network connection was lost|load failed|failed to fetch|offline/i.test(message)) return 'The connection dropped before the answer finished.';
  if (/usage limit/i.test(message)) return message;
  if (/sign in/i.test(message)) return 'Your ChatGPT session expired. Sign in again from Settings.';
  return message.length > 220 ? `${message.slice(0, 220)}…` : message;
}

/** Label while the model is writing a tool call, before it runs. */
function beginLabel(name: string): string {
  switch (name) {
    case 'create_app': return 'Writing the tool';
    case 'write_app': return 'Rewriting the tool';
    case 'edit_app': return 'Writing changes';
    case 'deploy_function': return 'Writing the server function';
    case 'read_app': return 'Reading the tool';
    case 'read_skill':
    case 'list_skills': return 'Checking Capgo skills';
    case 'create_widget': return 'Designing the widget';
    case 'update_widget': return 'Updating the widget';
    case 'read_widget': return 'Reading the widget';
    default: return 'Preparing the next step';
  }
}

const AUTHOR_URL = 'https://x.com/martindonadieu';
const CAPGO_URL = 'https://capgo.app/?utm_source=mapp&utm_medium=app&utm_campaign=settings';
// App Review 2.5.19: live updates are disclosed to users (and in store/app-review-notes.md for App Review).
const LIVE_UPDATES_DISCLOSURE = "Forgr uses Capgo live updates to deliver bug fixes and small improvements between App Store and Google Play releases. Live updates only change the app's web content. New features and permissions always come through a store update.";

function capgoLogo(): Element {
  const tpl = document.createElement('template');
  tpl.innerHTML = capgoSvg.trim(); // bundled static asset, not user content
  const logo = tpl.content.firstElementChild as SVGElement;
  logo.setAttribute('class', 'capgo-logo');
  logo.setAttribute('aria-hidden', 'true');
  return logo;
}

/**
 * Opens a link in Safari itself (not an in-app browser). In the iOS shell,
 * Capacitor hands window.open targets to UIApplication.open.
 */
function openInSafari(url: string): void {
  window.open(url, '_blank', 'noopener');
}
