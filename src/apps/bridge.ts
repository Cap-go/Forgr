import { Capacitor } from '@capacitor/core';
import { customWidgetStore } from '../widget/custom';
import { findCapability, type CapabilityContext } from './capabilities';
import type { MiniAppMeta } from './store';

export interface LogEntry {
  level: string;
  message: string;
  at: number;
}

export interface BridgeHost {
  requestSecret(spec: { name: string; label: string; kind: import('../secrets').SecretKind; username?: string; appName: string }): Promise<{ saved: boolean }>;
  goHome(): void;
  openEditor(prompt?: string): void;
  openSwitcher(): void;
}

const MAX_LOGS = 80;
const logs = new Map<string, LogEntry[]>();

export function getLogs(appId: string): LogEntry[] {
  return logs.get(appId) ?? [];
}

export function clearLogs(appId: string): void {
  logs.delete(appId);
}

/** Connects one running mini app iframe to native plugins and the host shell. */
export class AppBridge {
  private readonly disposers: Array<() => void | Promise<void>> = [];
  private readonly ctx: CapabilityContext;
  private disposed = false;
  private widgetSubscribed = false;
  private flushingWidgets: Promise<void> | null = null;
  private readonly pendingEventAcks = new Map<string, (handled: boolean) => void>();
  private readonly deliveredWidgetEvents = new Set<string>();
  private readonly pendingAckRetry = new Map<string, string>();
  private readonly onMessage = (event: MessageEvent): void => {
    if (event.source !== this.frame.contentWindow) return;
    void this.handle(event.data as BridgeMessage);
  };

  constructor(
    private readonly frame: HTMLIFrameElement,
    private readonly app: MiniAppMeta,
    private readonly host: BridgeHost,
  ) {
    this.ctx = {
      app,
      native: Capacitor.isNativePlatform(),
      emit: (name, payload) => {
        if (this.disposed) return;
        this.frame.contentWindow?.postMessage({ __mapp: 'event', name, payload }, '*');
      },
      onDispose: (fn) => {
        if (this.disposed) void Promise.resolve().then(fn).catch(() => undefined);
        else this.disposers.push(fn);
      },
      host: {
        goHome: () => this.host.goHome(),
        openEditor: (prompt) => this.host.openEditor(prompt),
        requestSecret: (spec) => this.host.requestSecret(spec),
      },
    };
    window.addEventListener('message', this.onMessage);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('message', this.onMessage);
    for (const resolveAck of this.pendingEventAcks.values()) {
      resolveAck(false);
    }
    this.pendingEventAcks.clear();
    const fns = this.disposers.splice(0).reverse();
    for (const fn of fns) {
      try {
        void Promise.resolve(fn()).catch((error: unknown) => console.warn('[mapp] dispose failed', error));
      } catch (error) {
        console.warn('[mapp] dispose failed', error);
      }
    }
  }

  private async handle(msg: BridgeMessage): Promise<void> {
    if (!msg || typeof msg !== 'object') return;
    if (msg.__mapp === 'subscribe') {
      if (msg.name === 'widget.action') {
        this.widgetSubscribed = true;
        void this.flushWidgetEvents();
      }
      return;
    }
    if (msg.__mapp === 'unsubscribe') {
      if (msg.name === 'widget.action') {
        this.widgetSubscribed = false;
      }
      return;
    }
    if (msg.__mapp === 'event-ack') {
      if (msg.name === 'widget.action' && typeof msg.eventId === 'string') {
        const resolveAck = this.pendingEventAcks.get(msg.eventId);
        if (resolveAck) {
          this.pendingEventAcks.delete(msg.eventId);
          resolveAck(msg.handled === true);
        }
      }
      return;
    }
    if (msg.__mapp === 'gesture') {
      if (msg.name === 'pinch-in') this.host.openSwitcher();
      return;
    }
    if (msg.__mapp === 'log') {
      const list = logs.get(this.app.id) ?? [];
      list.push({ level: String(msg.level), message: String(msg.message), at: Date.now() });
      logs.set(this.app.id, list.slice(-MAX_LOGS));
      return;
    }
    if (msg.__mapp !== 'call') return;
    try {
      const result = await this.call(String(msg.method), (msg.args ?? {}) as Record<string, unknown>);
      this.reply(msg.id, { result });
    } catch (error) {
      this.reply(msg.id, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Delivers queued Home Screen widget actions one at a time and acknowledges only received events. */
  async flushWidgetEvents(): Promise<void> {
    if (this.flushingWidgets) return this.flushingWidgets;
    this.flushingWidgets = this.flushWidgetEventsOnce().finally(() => {
      this.flushingWidgets = null;
    });
    return this.flushingWidgets;
  }

  private emitWidgetEventAndAwaitReceipt(payload: Record<string, unknown> & { eventId: string }): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.disposed || !this.widgetSubscribed || !this.frame.contentWindow) {
        resolve(false);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pendingEventAcks.delete(payload.eventId);
        resolve(false);
      }, 2000);
      this.pendingEventAcks.set(payload.eventId, (handled) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(handled);
      });
      this.ctx.emit('widget.action', payload);
    });
  }

  private async flushWidgetEventsOnce(): Promise<void> {
    if (this.disposed || !this.widgetSubscribed) return;
    await customWidgetStore.load();
    for (const [eventId, activityId] of [...this.pendingAckRetry]) {
      if (this.disposed) return;
      if (customWidgetStore.get(activityId)?.appId !== this.app.id) {
        this.pendingAckRetry.delete(eventId);
        continue;
      }
      if (await customWidgetStore.acknowledgeEvents([eventId])) {
        this.pendingAckRetry.delete(eventId);
      }
    }
    if (!customWidgetStore.forApp(this.app.id).length) return;
    await customWidgetStore.reconcileFromNative();
    const owned = customWidgetStore.forApp(this.app.id);
    if (!owned.length || this.disposed || !this.widgetSubscribed) return;
    const pending = await customWidgetStore.listPendingEvents(owned.map((w) => w.id));
    if (!pending.length || this.disposed || !this.widgetSubscribed) return;

    const sorted = [...pending].sort((a, b) => a.createdAt - b.createdAt);
    for (const ev of sorted) {
      if (this.disposed || !this.widgetSubscribed) break;
      if (customWidgetStore.get(ev.activityId)?.appId !== this.app.id) continue;
      if (this.deliveredWidgetEvents.has(ev.eventId)) {
        const acked = await customWidgetStore.acknowledgeEvents([ev.eventId]);
        if (acked) this.pendingAckRetry.delete(ev.eventId);
        else this.pendingAckRetry.set(ev.eventId, ev.activityId);
        continue;
      }
      const handled = await this.emitWidgetEventAndAwaitReceipt({
        eventId: ev.eventId,
        widgetId: ev.activityId,
        actionId: ev.actionId,
        eventName: ev.eventName,
        sourceId: ev.sourceId,
        payload: ev.payload ?? null,
        state: ev.state,
        timers: ev.timers,
        createdAt: ev.createdAt,
      });
      if (!handled) break;
      this.deliveredWidgetEvents.add(ev.eventId);
      if (customWidgetStore.get(ev.activityId)?.appId !== this.app.id) continue;
      const acked = await customWidgetStore.acknowledgeEvents([ev.eventId]);
      if (acked) this.pendingAckRetry.delete(ev.eventId);
      else this.pendingAckRetry.set(ev.eventId, ev.activityId);
    }
  }

  private reply(id: unknown, body: { result?: unknown; error?: string }): void {
    this.frame.contentWindow?.postMessage({ __mapp: 'reply', id, ...body }, '*');
  }

  private async call(method: string, args: Record<string, unknown>): Promise<unknown> {
    const capability = findCapability(method);
    if (!capability) throw new Error(`Unknown capability "${method}". Not available in Forgr.`);
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    return capability.run(safeArgs, this.ctx);
  }
}

type BridgeMessage = {
  __mapp?: 'call' | 'log' | 'gesture' | 'event' | 'event-ack' | 'subscribe' | 'unsubscribe';
  id?: number;
  method?: string;
  args?: unknown;
  level?: string;
  message?: string;
  name?: string;
  eventId?: string;
  handled?: boolean;
};
