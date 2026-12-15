import {
  CapgoWidgetKit,
  createTemplateActivityRecord,
  resolveTemplateSurface,
  type JsonObject,
  type ResolvedSvgTemplateLayout,
  type SvgTemplateActionEvent,
  type SvgTemplateActivityRecord,
  type SvgTemplateDefinition,
  type SvgTemplateState,
  type SvgTemplateTimerState,
} from '@capgo/capacitor-widget-kit';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { toolUrl, type WidgetSize } from './layout';
import { normalizeHexColor, normalizeWidgetSize } from './validate';

export const CUSTOM_WIDGET_KIND = 'ForgrCustomWidget';

const WIDGETS_ROOT = 'mapp/widgets';
const ACTIVE_KEY = 'forgr_active_custom_widget_v1';
const PENDING_ACTIVE_KEY = 'forgr_pending_active_widget_v1';
const WEB_FALLBACK_KEY = 'forgr_custom_widgets_v1';
const PENDING_NATIVE_UPDATES_KEY = 'forgr_pending_widget_updates_v1';
const PENDING_NATIVE_DELETES_KEY = 'forgr_pending_widget_deletes_v1';
const PENDING_NATIVE_DELETES_FILE = 'mapp/widgets-pending-deletes.json';

export interface CustomWidgetMeta {
  id: string;
  name: string;
  emoji: string;
  color: string;
  description: string;
  size: WidgetSize;
  appId?: string;
  backgroundColor: string;
  definition: SvgTemplateDefinition;
  state: SvgTemplateState;
  timers: Record<string, SvgTemplateTimerState>;
  revision: number;
  createdAt: number;
  updatedAt: number;
  origin?: 'chat' | 'link' | 'app' | 'template';
}

export interface CreateCustomWidgetInput {
  id?: string;
  name: string;
  emoji?: string;
  color?: string;
  description?: string;
  size?: WidgetSize;
  appId?: string;
  backgroundColor?: string;
  definition: SvgTemplateDefinition;
  state?: SvgTemplateState;
  origin?: CustomWidgetMeta['origin'];
  activate?: boolean;
}

export type UpdateCustomWidgetPatch = Partial<
  Pick<CustomWidgetMeta, 'name' | 'emoji' | 'color' | 'description' | 'size' | 'appId' | 'backgroundColor' | 'definition' | 'state'>
>;

export function widgetUrl(id: string): string {
  return `mapp://widget?id=${encodeURIComponent(id)}`;
}

export function widgetOpenUrl(widget: Pick<CustomWidgetMeta, 'id' | 'appId'>): string {
  return widget.appId ? toolUrl(widget.appId) : widgetUrl(widget.id);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function newWidgetId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 8);
}

const SAFE_WIDGET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;

/** Validates that a widget ID is a single safe path segment without traversal characters. */
export function assertSafeWidgetId(id: string): string {
  if (typeof id !== 'string' || !SAFE_WIDGET_ID_RE.test(id)) {
    throw new Error(`Invalid widget id "${String(id)}": must be 1-96 letters, digits, "-" or "_".`);
  }
  return id;
}

function widgetPath(id: string): string {
  return `${WIDGETS_ROOT}/${assertSafeWidgetId(id)}/widget.json`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeJson(base: JsonObject, patch: JsonObject): JsonObject {
  const out = cloneJson(base);
  for (const [key, value] of Object.entries(patch)) {
    const existing = out[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      out[key] = mergeJson(existing as JsonObject, value as JsonObject);
    } else {
      out[key] = cloneJson(value);
    }
  }
  return out;
}

function readLocalPref(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeLocalPref(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / test env issues.
  }
}

function readPendingActiveId(): string | null {
  const raw = readLocalPref(PENDING_ACTIVE_KEY);
  return raw && SAFE_WIDGET_ID_RE.test(raw) ? raw : null;
}

function readPendingNativeUpdates(): Map<string, boolean> {
  const raw = readLocalPref(PENDING_NATIVE_UPDATES_KEY);
  const map = new Map<string, boolean>();
  if (!raw) return map;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'boolean' && SAFE_WIDGET_ID_RE.test(k)) {
          map.set(k, v);
        }
      }
    }
  } catch {
    // Ignore corrupt cache.
  }
  return map;
}

function parsePendingNativeDeleteList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const ids: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && SAFE_WIDGET_ID_RE.test(item)) {
        ids.push(item);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

function readPendingNativeDeletes(): Set<string> {
  return new Set(parsePendingNativeDeleteList(readLocalPref(PENDING_NATIVE_DELETES_KEY)));
}

function isFilesystemUnavailableError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /indexedDB|window is not defined|not implemented|unimplemented|unavailable/i.test(msg);
}

function isNotFoundError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  const msg = error instanceof Error ? error.message : String(error);
  return code === 'OS-PLUG-FILE-0008'
    || code === 'ENOENT'
    || code === 'NOT_FOUND'
    || /does not exist|not exist|no such file|not found|enoent/i.test(msg);
}

type Listener = () => void;

export type WidgetFsAdapter = Pick<typeof Filesystem, 'readdir' | 'readFile' | 'writeFile' | 'rmdir'>;

export type WidgetKitAdapter = Pick<
  typeof CapgoWidgetKit,
  | 'getTemplateActivity'
  | 'listTemplateActivities'
  | 'startTemplateWidget'
  | 'updateTemplateActivity'
  | 'endTemplateActivity'
  | 'performTemplateAction'
  | 'listTemplateEvents'
  | 'acknowledgeTemplateEvents'
  | 'reloadWidgets'
>;

/** Stores user-designed interactive Home Screen widgets and keeps them synced both ways with CapgoWidgetKit. */
export class CustomWidgetStore {
  private widgets: CustomWidgetMeta[] = [];
  private loaded = false;
  private loading: Promise<CustomWidgetMeta[]> | null = null;
  private activeId: string | null = readLocalPref(ACTIVE_KEY);
  private pendingActiveId: string | null = readPendingActiveId();
  private syncedActiveId: string | null = null;
  private pendingDemoteIds = new Set<string>();
  private pendingNativeUpdates = readPendingNativeUpdates();
  private pendingNativeDeletes = readPendingNativeDeletes();
  private diskStorageAvailable = false;
  private diskBackedIds = new Set<string>();
  private listeners = new Set<Listener>();
  private useFallbackStorage = false;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private readonly fs: WidgetFsAdapter;
  private readonly kit: WidgetKitAdapter;

  constructor(fs: WidgetFsAdapter = Filesystem, kit: WidgetKitAdapter = CapgoWidgetKit) {
    this.fs = fs;
    this.kit = kit;
  }

  private enqueueStoreOp<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.catch(() => undefined).then(task);
    this.mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private savePendingNativeUpdates(): void {
    writeLocalPref(
      PENDING_NATIVE_UPDATES_KEY,
      this.pendingNativeUpdates.size ? JSON.stringify(Object.fromEntries(this.pendingNativeUpdates)) : null,
    );
  }

  private async persistPendingNativeDeletesStrict(): Promise<void> {
    const payload = JSON.stringify([...this.pendingNativeDeletes]);
    let saved = false;
    let lastError: unknown = null;

    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(PENDING_NATIVE_DELETES_KEY, payload);
        saved = true;
      } catch (error) {
        lastError = error;
      }
    }

    if (!this.useFallbackStorage) {
      try {
        await this.fs.writeFile({
          path: PENDING_NATIVE_DELETES_FILE,
          data: payload,
          directory: Directory.Data,
          encoding: Encoding.UTF8,
          recursive: true,
        });
        this.diskStorageAvailable = true;
        saved = true;
      } catch (error) {
        lastError = error;
      }
    }

    if (!saved) {
      throw lastError ?? new Error('Could not persist pending native widget deletion.');
    }
  }

  private async persistPendingNativeDeletesBestEffort(): Promise<void> {
    const payload = this.pendingNativeDeletes.size ? JSON.stringify([...this.pendingNativeDeletes]) : null;
    writeLocalPref(PENDING_NATIVE_DELETES_KEY, payload);
    if (!this.useFallbackStorage && this.diskStorageAvailable) {
      await this.fs.writeFile({
        path: PENDING_NATIVE_DELETES_FILE,
        data: JSON.stringify([...this.pendingNativeDeletes]),
        directory: Directory.Data,
        encoding: Encoding.UTF8,
        recursive: true,
      }).catch(() => undefined);
    }
  }

  private saveFallbackMap(): void {
    const map: Record<string, CustomWidgetMeta> = {};
    for (const widget of this.widgets) map[widget.id] = widget;
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(WEB_FALLBACK_KEY, JSON.stringify(map));
    }
  }

  private loadFallbackMap(): CustomWidgetMeta[] {
    const raw = readLocalPref(WEB_FALLBACK_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as Record<string, CustomWidgetMeta>;
      return Object.values(parsed).filter((item) => item && typeof item.id === 'string');
    } catch {
      return [];
    }
  }

  private async writeWidgetFile(widget: CustomWidgetMeta): Promise<void> {
    if (this.useFallbackStorage) {
      this.saveFallbackMap();
      return;
    }
    try {
      await this.fs.writeFile({
        path: widgetPath(widget.id),
        data: JSON.stringify(widget, null, 2),
        directory: Directory.Data,
        encoding: Encoding.UTF8,
        recursive: true,
      });
      this.diskStorageAvailable = true;
      this.diskBackedIds.add(widget.id);
    } catch (error) {
      if (isFilesystemUnavailableError(error) && !this.diskStorageAvailable && this.diskBackedIds.size === 0) {
        this.useFallbackStorage = true;
        this.saveFallbackMap();
      } else {
        throw error;
      }
    }
  }

  private async deleteWidgetDir(id: string): Promise<void> {
    const safeId = assertSafeWidgetId(id);
    try {
      await this.fs.rmdir({
        path: `${WIDGETS_ROOT}/${safeId}`,
        directory: Directory.Data,
        recursive: true,
      });
      this.diskBackedIds.delete(safeId);
    } catch (error) {
      if (isNotFoundError(error)) {
        this.diskBackedIds.delete(safeId);
      } else {
        throw error;
      }
    }
  }

  load(): Promise<CustomWidgetMeta[]> {
    if (this.loaded) return Promise.resolve(this.list());
    if (!this.loading) {
      this.loading = (async () => {
        const loaded: CustomWidgetMeta[] = [];
        let fsOk = false;
        try {
          const res = await this.fs.readdir({ path: WIDGETS_ROOT, directory: Directory.Data });
          fsOk = true;
          this.diskStorageAvailable = true;
          for (const entry of res.files) {
            if (entry.type !== 'directory') continue;
            try {
              const file = await this.fs.readFile({
                path: widgetPath(entry.name),
                directory: Directory.Data,
                encoding: Encoding.UTF8,
              });
              const text = typeof file.data === 'string' ? file.data : await file.data.text();
              if (text) {
                const parsed = JSON.parse(text) as CustomWidgetMeta;
                loaded.push(parsed);
                this.diskBackedIds.add(parsed.id);
              }
            } catch {
              // Skip unreadable widget folder.
            }
          }
        } catch (error) {
          if (isFilesystemUnavailableError(error) && !this.diskStorageAvailable && this.diskBackedIds.size === 0) {
            this.useFallbackStorage = true;
          }
        }
        if (!this.useFallbackStorage) {
          try {
            const pendingFile = await this.fs.readFile({
              path: PENDING_NATIVE_DELETES_FILE,
              directory: Directory.Data,
              encoding: Encoding.UTF8,
            });
            const pendingText = typeof pendingFile.data === 'string' ? pendingFile.data : await pendingFile.data.text();
            this.diskStorageAvailable = true;
            for (const id of parsePendingNativeDeleteList(pendingText)) {
              this.pendingNativeDeletes.add(id);
            }
          } catch (error) {
            if (!isNotFoundError(error) && isFilesystemUnavailableError(error) && !this.diskStorageAvailable && this.diskBackedIds.size === 0) {
              this.useFallbackStorage = true;
            }
          }
        }
        this.widgets = fsOk && !this.useFallbackStorage ? loaded : this.loadFallbackMap();
        this.loaded = true;
        if (this.activeId && !this.get(this.activeId)) {
          this.activeId = this.defaultEligibleWidgets()[0]?.id ?? null;
          writeLocalPref(ACTIVE_KEY, this.activeId);
        }
        return this.list();
      })().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private defaultEligibleWidgets(): CustomWidgetMeta[] {
    return this.list().filter((w) => w.origin !== 'link');
  }

  list(): CustomWidgetMeta[] {
    return [...this.widgets].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): CustomWidgetMeta | undefined {
    return this.widgets.find((w) => w.id === id);
  }

  require(id: string): CustomWidgetMeta {
    const widget = this.get(id);
    if (!widget) throw new Error(`No widget with id "${id}". Call list_widgets to see ids.`);
    return widget;
  }

  forApp(appId: string): CustomWidgetMeta[] {
    return this.list().filter((w) => w.appId === appId);
  }

  getActiveId(): string | null {
    return this.activeId && this.get(this.activeId) ? this.activeId : null;
  }

  private definitionWithMeta(widget: CustomWidgetMeta, isDefaultOverride?: boolean): SvgTemplateDefinition {
    const isDefault = isDefaultOverride ?? (this.getActiveId() === widget.id);
    const metadata: JsonObject = {
      ...(widget.definition.metadata ?? {}),
      forgrWidgetId: widget.id,
      name: widget.name,
      emoji: widget.emoji,
      color: widget.color,
      size: widget.size,
      appId: widget.appId ?? null,
      backgroundColor: widget.backgroundColor,
      isDefault,
    };
    return {
      ...cloneJson(widget.definition),
      metadata,
    };
  }

  private async pushToNative(
    widget: CustomWidgetMeta,
    options?: { includeState?: boolean; createOnly?: boolean; isDefault?: boolean },
  ): Promise<SvgTemplateActivityRecord | null> {
    try {
      const defWithMeta = this.definitionWithMeta(widget, options?.isDefault);
      const openUrl = widgetOpenUrl(widget);
      const existing = await this.kit.getTemplateActivity({ activityId: widget.id }).catch(() => ({ activity: null }));
      if (existing.activity && existing.activity.status === 'active') {
        // Startup sync only ensures missing widgets exist natively; calling updateTemplateActivity
        // would overwrite concurrent Home Screen actions via non-atomic native read-modify-write.
        if (options?.createOnly) {
          return existing.activity;
        }
        const res = await this.kit.updateTemplateActivity({
          activityId: widget.id,
          definition: defWithMeta,
          ...(options?.includeState !== false ? { state: cloneJson(widget.state) } : {}),
          openUrl,
        });
        await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
        return res.activity ?? null;
      }

      const res = await this.kit.startTemplateWidget({
        activityId: widget.id,
        definition: defWithMeta,
        state: cloneJson(widget.state),
        openUrl,
      });
      await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
      return res.activity ?? null;
    } catch {
      return null;
    }
  }

  async syncAll(): Promise<void> {
    return this.enqueueStoreOp(() => this.syncAllUnlocked());
  }

  private async syncAllUnlocked(): Promise<void> {
    await this.load();
    await this.reconcileFromNativeUnlocked();

    let deletedNatively = false;
    for (const staleDeletedId of [...this.pendingNativeDeletes]) {
      if (this.get(staleDeletedId)) {
        this.pendingNativeDeletes.delete(staleDeletedId);
        await this.persistPendingNativeDeletesBestEffort();
        continue;
      }
      try {
        await this.kit.endTemplateActivity({ activityId: staleDeletedId });
        this.pendingNativeDeletes.delete(staleDeletedId);
        await this.persistPendingNativeDeletesBestEffort();
        deletedNatively = true;
      } catch {
        try {
          const existing = await this.kit.getTemplateActivity({ activityId: staleDeletedId });
          if (!existing.activity || existing.activity.status !== 'active') {
            this.pendingNativeDeletes.delete(staleDeletedId);
            await this.persistPendingNativeDeletesBestEffort();
          }
        } catch {
          // Plugin remains unavailable; retain pending delete for a future sync.
        }
      }
    }
    if (deletedNatively) {
      await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
    }

    let activeId = this.getActiveId();
    if (this.pendingActiveId && !this.get(this.pendingActiveId)) {
      this.pendingActiveId = null;
      writeLocalPref(PENDING_ACTIVE_KEY, null);
    }
    let activeWidgetHasDefault = false;
    let adoptedNativeChange = false;
    let activatedFromPending = false;
    for (const widget of this.list()) {
      const pendingIncludeState = this.pendingNativeUpdates.get(widget.id);
      const hasPendingUpdate = pendingIncludeState !== undefined;
      const wantsPendingActivate = this.pendingActiveId === widget.id;
      const needsOutboundPush = hasPendingUpdate || wantsPendingActivate;
      const native = await this.pushToNative(widget, {
        includeState: hasPendingUpdate ? pendingIncludeState : false,
        createOnly: !needsOutboundPush,
        isDefault: wantsPendingActivate || widget.id === activeId,
      });
      if (native) {
        if (hasPendingUpdate && this.pendingNativeUpdates.delete(widget.id)) {
          this.savePendingNativeUpdates();
        }
        if (native.revision > widget.revision || native.updatedAt > widget.updatedAt) {
          if (!pendingIncludeState) {
            widget.state = cloneJson(native.state);
          }
          widget.timers = cloneJson(native.timers);
          widget.revision = native.revision;
          widget.updatedAt = native.updatedAt;
          await this.writeWidgetFile(widget);
          adoptedNativeChange = true;
        }
        if (wantsPendingActivate) {
          const previousActiveId = activeId;
          this.activeId = widget.id;
          writeLocalPref(ACTIVE_KEY, widget.id);
          this.pendingActiveId = null;
          writeLocalPref(PENDING_ACTIVE_KEY, null);
          activeId = widget.id;
          if (previousActiveId && previousActiveId !== widget.id) {
            this.pendingDemoteIds.add(previousActiveId);
          }
          if (native.definition.metadata?.isDefault === true) {
            activeWidgetHasDefault = true;
            this.pendingDemoteIds.delete(widget.id);
          }
          activatedFromPending = true;
          adoptedNativeChange = true;
        } else if (!activeId && native.definition.metadata?.isDefault === true && widget.origin !== 'link') {
          this.activeId = widget.id;
          writeLocalPref(ACTIVE_KEY, widget.id);
          activeId = widget.id;
          activeWidgetHasDefault = true;
          this.pendingDemoteIds.delete(widget.id);
        } else if (widget.id === activeId && native.definition.metadata?.isDefault === true) {
          activeWidgetHasDefault = true;
          this.pendingDemoteIds.delete(widget.id);
        } else if (widget.id !== activeId && native.definition.metadata?.isDefault === true) {
          this.pendingDemoteIds.add(widget.id);
        }
      }
    }
    if (activatedFromPending && this.pendingDemoteIds.size > 0) {
      await this.flushPendingDemotesUnlocked(activeId);
    }
    this.syncedActiveId = activeId && activeWidgetHasDefault && this.pendingDemoteIds.size === 0 ? activeId : null;
    if (adoptedNativeChange) {
      this.emit();
    }
  }

  /**
   * Synchronizes the secondary `isDefault` native flag for another widget as best-effort so failures
   * never reject or suppress `emit()` after the primary active-widget switch/create/delete succeeds.
   */
  private async syncDefaultFlagUnlocked(id: string, isDefault: boolean): Promise<void> {
    const safeId = assertSafeWidgetId(id);
    let nativeUpdated = false;
    try {
      const widget = this.get(safeId);
      if (!widget || (this.activeId === safeId) !== isDefault) {
        if (!isDefault) this.pendingDemoteIds.delete(safeId);
        return;
      }
      const includeState = this.pendingNativeUpdates.get(safeId) === true;
      const native = await this.pushToNative(widget, { includeState, isDefault });
      if (!native) {
        console.warn(`[CustomWidgetStore] Native sync default flag (${isDefault}) failed for widget "${safeId}".`);
        if (!isDefault) {
          this.pendingDemoteIds.add(safeId);
        }
        this.syncedActiveId = null;
        return;
      }
      nativeUpdated = true;
      if (this.pendingNativeUpdates.delete(safeId)) {
        this.savePendingNativeUpdates();
      }
      if (!isDefault) {
        this.pendingDemoteIds.delete(safeId);
      }
      if (!includeState) {
        widget.state = cloneJson(native.state);
      }
      widget.timers = cloneJson(native.timers);
      widget.revision = native.revision;
      widget.updatedAt = native.updatedAt;
      await this.writeWidgetFile(widget);
      if (isDefault && this.activeId === safeId && this.pendingDemoteIds.size === 0) {
        this.syncedActiveId = safeId;
      }
    } catch (error) {
      console.warn(`[CustomWidgetStore] Failed to sync default flag (${isDefault}) for widget "${safeId}":`, error);
      if (!nativeUpdated && !isDefault) {
        this.pendingDemoteIds.add(safeId);
        this.syncedActiveId = null;
      }
    }
  }

  private async flushPendingDemotesUnlocked(activeId: string | null): Promise<void> {
    if (activeId) {
      this.pendingDemoteIds.delete(activeId);
    }
    for (const staleId of [...this.pendingDemoteIds]) {
      await this.syncDefaultFlagUnlocked(staleId, false);
    }
  }

  async setActive(id: string): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.setActiveUnlocked(safeId));
  }

  private async setActiveUnlocked(safeId: string): Promise<CustomWidgetMeta> {
    await this.load();
    const target = this.require(safeId);
    const previousId = this.getActiveId();
    if (previousId === target.id && this.syncedActiveId === target.id && this.pendingDemoteIds.size === 0) {
      return target;
    }

    const includeState = this.pendingNativeUpdates.get(safeId) === true;
    const nativeTarget = await this.pushToNative(target, { includeState, isDefault: true });
    if (!nativeTarget) {
      throw new Error(`Could not activate widget "${target.name}" on the Home Screen.`);
    }

    if (this.pendingNativeUpdates.delete(safeId)) {
      this.savePendingNativeUpdates();
    }
    this.activeId = target.id;
    writeLocalPref(ACTIVE_KEY, target.id);
    this.pendingActiveId = null;
    writeLocalPref(PENDING_ACTIVE_KEY, null);
    if (previousId && previousId !== target.id) {
      this.pendingDemoteIds.add(previousId);
    }
    this.syncedActiveId = null;
    if (!includeState) {
      target.state = cloneJson(nativeTarget.state);
    }
    target.timers = cloneJson(nativeTarget.timers);
    target.revision = nativeTarget.revision;
    target.updatedAt = nativeTarget.updatedAt;
    await this.writeWidgetFile(target);

    await this.flushPendingDemotesUnlocked(target.id);
    this.syncedActiveId = this.pendingDemoteIds.size === 0 ? target.id : null;
    this.emit();
    return target;
  }

  async create(input: CreateCustomWidgetInput): Promise<CustomWidgetMeta> {
    const id = assertSafeWidgetId(input.id?.trim() || newWidgetId());
    return this.enqueueStoreOp(() => this.createUnlocked(id, input));
  }

  private async createUnlocked(id: string, input: CreateCustomWidgetInput): Promise<CustomWidgetMeta> {
    await this.load();
    const now = Date.now();
    const size = normalizeWidgetSize(input.size);
    const state = cloneJson(input.state ?? {});
    const definition = cloneJson(input.definition);
    const previewRecord = createTemplateActivityRecord(definition, state, {
      activityId: id,
      openUrl: widgetOpenUrl({ id, appId: input.appId }),
      updatedAt: now,
    });
    const widget: CustomWidgetMeta = {
      id,
      name: input.name.trim().slice(0, 40) || 'My Widget',
      emoji: input.emoji?.trim() || '🧩',
      color: normalizeHexColor(input.color, '#0a84ff'),
      description: input.description?.trim() ?? '',
      size,
      ...(input.appId ? { appId: input.appId } : {}),
      backgroundColor: normalizeHexColor(input.backgroundColor, '#1c1c1e'),
      definition,
      state: previewRecord.state,
      timers: previewRecord.timers,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      origin: input.origin ?? 'chat',
    };
    const previousId = this.getActiveId();
    const shouldActivate = input.activate !== undefined ? input.activate : !previousId;
    const existingIdx = this.widgets.findIndex((w) => w.id === widget.id);
    const prevWidget = existingIdx >= 0 ? this.widgets[existingIdx] : undefined;
    if (existingIdx >= 0) this.widgets[existingIdx] = widget;
    else this.widgets.push(widget);
    try {
      await this.writeWidgetFile(widget);
    } catch (error) {
      if (existingIdx >= 0 && prevWidget) {
        this.widgets[existingIdx] = prevWidget;
      } else {
        const idx = this.widgets.indexOf(widget);
        if (idx >= 0) this.widgets.splice(idx, 1);
      }
      throw error;
    }
    if (this.pendingNativeDeletes.delete(widget.id)) {
      await this.persistPendingNativeDeletesBestEffort();
    }

    const native = await this.pushToNative(widget, { includeState: true, isDefault: shouldActivate });
    if (native) {
      if (this.pendingNativeUpdates.delete(widget.id)) {
        this.savePendingNativeUpdates();
      }
      widget.timers = cloneJson(native.timers);
      widget.revision = native.revision;
      widget.updatedAt = native.updatedAt;
      if (shouldActivate || this.pendingActiveId === widget.id) {
        this.pendingActiveId = null;
        writeLocalPref(PENDING_ACTIVE_KEY, null);
      }
      if (shouldActivate) {
        this.activeId = widget.id;
        writeLocalPref(ACTIVE_KEY, widget.id);
        if (previousId && previousId !== widget.id) {
          this.pendingDemoteIds.add(previousId);
        }
        this.syncedActiveId = null;
      }
      await this.writeWidgetFile(widget);
      if (shouldActivate) {
        await this.flushPendingDemotesUnlocked(widget.id);
        this.syncedActiveId = this.pendingDemoteIds.size === 0 ? widget.id : null;
      }
    } else {
      this.pendingNativeUpdates.set(widget.id, true);
      this.savePendingNativeUpdates();
      if (shouldActivate) {
        this.pendingActiveId = widget.id;
        writeLocalPref(PENDING_ACTIVE_KEY, widget.id);
      }
    }
    this.emit();
    return widget;
  }

  async update(id: string, patch: UpdateCustomWidgetPatch): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.updateUnlocked(safeId, patch));
  }

  private async updateUnlocked(safeId: string, patch: UpdateCustomWidgetPatch): Promise<CustomWidgetMeta> {
    await this.load();
    const hasExplicitState = patch.state !== undefined;
    const hasPendingState = this.pendingNativeUpdates.get(safeId) === true;
    const includeState = hasExplicitState || hasPendingState;
    if (!includeState) {
      await this.reconcileFromNativeUnlocked(safeId);
    }
    const widget = this.require(safeId);
    const prevSnapshot = cloneJson(widget);
    try {
      if (patch.name !== undefined && patch.name.trim()) widget.name = patch.name.trim().slice(0, 40);
      if (patch.emoji !== undefined && patch.emoji.trim()) widget.emoji = patch.emoji.trim();
      if (patch.color !== undefined) widget.color = normalizeHexColor(patch.color, widget.color);
      if (patch.description !== undefined) widget.description = patch.description.trim();
      if (patch.size !== undefined) widget.size = normalizeWidgetSize(patch.size, widget.size);
      if ('appId' in patch) widget.appId = patch.appId || undefined;
      if (patch.backgroundColor !== undefined) widget.backgroundColor = normalizeHexColor(patch.backgroundColor, widget.backgroundColor);
      if (patch.definition !== undefined) widget.definition = cloneJson(patch.definition);
      if (hasExplicitState) widget.state = cloneJson(patch.state!);
      widget.updatedAt = Date.now();
      widget.revision += 1;

      const reconciled = createTemplateActivityRecord(widget.definition, widget.state, {
        activityId: widget.id,
        openUrl: widgetOpenUrl(widget),
        revision: widget.revision,
        updatedAt: widget.updatedAt,
        timers: widget.timers,
      });
      widget.timers = reconciled.timers;
      await this.writeWidgetFile(widget);
    } catch (error) {
      Object.assign(widget, prevSnapshot);
      throw error;
    }

    const wantsPendingActivate = this.pendingActiveId === widget.id;
    const native = await this.pushToNative(widget, {
      includeState,
      ...(wantsPendingActivate ? { isDefault: true } : {}),
    });
    if (native) {
      if (this.pendingNativeUpdates.delete(widget.id)) {
        this.savePendingNativeUpdates();
      }
      if (!includeState) {
        widget.state = cloneJson(native.state);
      }
      widget.timers = cloneJson(native.timers);
      widget.revision = native.revision;
      widget.updatedAt = native.updatedAt;
      if (wantsPendingActivate) {
        const previousActiveId = this.getActiveId();
        this.activeId = widget.id;
        writeLocalPref(ACTIVE_KEY, widget.id);
        this.pendingActiveId = null;
        writeLocalPref(PENDING_ACTIVE_KEY, null);
        if (previousActiveId && previousActiveId !== widget.id) {
          this.pendingDemoteIds.add(previousActiveId);
        }
        this.syncedActiveId = null;
      }
      await this.writeWidgetFile(widget);
      if (wantsPendingActivate) {
        await this.flushPendingDemotesUnlocked(widget.id);
        this.syncedActiveId = this.pendingDemoteIds.size === 0 ? widget.id : null;
      }
    } else {
      const nextIncludeState = Boolean(this.pendingNativeUpdates.get(widget.id)) || includeState;
      this.pendingNativeUpdates.set(widget.id, nextIncludeState);
      this.savePendingNativeUpdates();
    }
    this.emit();
    return widget;
  }

  /** Runs an atomic read-modify-create/update inside the store-wide mutation queue. */
  async upsertWith(
    id: string,
    builder: (existing: CustomWidgetMeta | undefined) => CreateCustomWidgetInput | UpdateCustomWidgetPatch,
    options?: { reconcileBeforeRead?: boolean },
  ): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(async () => {
      await this.load();
      if (options?.reconcileBeforeRead && this.get(safeId) && this.pendingNativeUpdates.get(safeId) !== true) {
        await this.reconcileFromNativeUnlocked(safeId);
      }
      const existing = this.get(safeId);
      const spec = builder(existing ? cloneJson(existing) : undefined);
      if (!existing) {
        return this.createUnlocked(safeId, spec as CreateCustomWidgetInput);
      }
      return this.updateUnlocked(safeId, spec as UpdateCustomWidgetPatch);
    });
  }

  async upsert(id: string, input: CreateCustomWidgetInput): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.upsertUnlocked(safeId, input));
  }

  private async upsertUnlocked(safeId: string, input: CreateCustomWidgetInput): Promise<CustomWidgetMeta> {
    await this.load();
    const existing = this.get(safeId);
    if (!existing) {
      return this.createUnlocked(safeId, input);
    }
    return this.updateUnlocked(safeId, {
      name: input.name,
      emoji: input.emoji,
      color: input.color,
      description: input.description,
      size: input.size,
      appId: input.appId,
      backgroundColor: input.backgroundColor,
      definition: input.definition,
      ...(input.state !== undefined ? { state: input.state } : {}),
    });
  }

  /**
   * Updates widget state locally and natively inside the store-wide mutation queue.
   * When `merge` is true, checks native action events after `updateTemplateActivity` so
   * overwritten actions trigger a re-merge retry while post-write actions adopt native state directly.
   */
  async setState(id: string, state: SvgTemplateState, merge = true): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.setStateUnlocked(safeId, state, merge));
  }

  private async setStateUnlocked(safeId: string, state: SvgTemplateState, merge = true): Promise<CustomWidgetMeta> {
    await this.load();
    const widget = this.require(safeId);
    if (!merge) {
      return this.updateUnlocked(safeId, { state: cloneJson(state) });
    }

    const MAX_MERGE_ATTEMPTS = 3;
    if (!this.pendingNativeUpdates.get(safeId)) {
      try {
        let knownEventIds: Set<string> | null = null;
        try {
          const beforeEvents = await this.kit.listTemplateEvents({ activityId: safeId });
          knownEventIds = new Set(beforeEvents.events.map((e) => e.eventId));
        } catch {
          knownEventIds = null;
        }
        const beforeRes = await this.kit.getTemplateActivity({ activityId: safeId }).catch(() => ({ activity: null }));
        if (beforeRes.activity && beforeRes.activity.status === 'active') {
          const initialBeforeUpdatedAt = beforeRes.activity.updatedAt;
          let beforeRev = beforeRes.activity.revision;
          let baseState = cloneJson(beforeRes.activity.state);
          const defWithMeta = this.definitionWithMeta(widget);
          const openUrl = widgetOpenUrl(widget);

          for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt += 1) {
            const mergedState = mergeJson(baseState, state);
            const res = await this.kit.updateTemplateActivity({
              activityId: safeId,
              definition: defWithMeta,
              state: mergedState,
              openUrl,
            });
            const applied = res.activity;
            if (!applied) break;
            if (knownEventIds === null) {
              if (applied.revision > beforeRev + 1) {
                console.warn(
                  `[CustomWidgetStore] Concurrent update detected for widget "${safeId}" (revision ${beforeRev} -> ${applied.revision}), but action replay is disabled because initial event listing failed.`,
                );
              }
            } else {
              const afterEvents = await this.kit.listTemplateEvents({ activityId: safeId }).catch(() => null);
              if (!afterEvents) {
                if (applied.revision > beforeRev + 1) {
                  console.warn(
                    `[CustomWidgetStore] Concurrent update detected for widget "${safeId}" (revision ${beforeRev} -> ${applied.revision}), and post-update event listing failed.`,
                  );
                }
              } else {
                let eventsList = afterEvents.events;
                let newEvents = eventsList.filter(
                  (e) => !knownEventIds!.has(e.eventId) && e.createdAt >= initialBeforeUpdatedAt,
                );
                if (applied.revision > beforeRev + 1 && newEvents.length === 0) {
                  for (let retry = 0; retry < 2 && newEvents.length === 0; retry += 1) {
                    await new Promise<void>((resolve) => setTimeout(resolve, 25));
                    const retriedEvents = await this.kit.listTemplateEvents({ activityId: safeId }).catch(() => null);
                    if (retriedEvents) {
                      eventsList = retriedEvents.events;
                      newEvents = eventsList.filter(
                        (e) => !knownEventIds!.has(e.eventId) && e.createdAt >= initialBeforeUpdatedAt,
                      );
                    }
                  }
                  if (newEvents.length === 0) {
                    console.warn(
                      `[CustomWidgetStore] Concurrent update detected for widget "${safeId}" (revision ${beforeRev} -> ${applied.revision}), but no matching action event became visible.`,
                    );
                  }
                }
                for (const ev of eventsList) knownEventIds.add(ev.eventId);
                if (newEvents.length > 0) {
                  const latestNative = (
                    await this.kit.getTemplateActivity({ activityId: safeId }).catch(() => ({ activity: null }))
                  ).activity;
                  if (
                    applied.revision === beforeRev + 1
                    && latestNative
                    && latestNative.status === 'active'
                    && latestNative.revision >= applied.revision + newEvents.length
                  ) {
                    // Events landed cleanly on top of our write; adopt the newer native snapshot directly.
                    if (this.pendingNativeUpdates.delete(safeId)) {
                      this.savePendingNativeUpdates();
                    }
                    widget.state = cloneJson(latestNative.state);
                    widget.timers = cloneJson(latestNative.timers);
                    widget.revision = latestNative.revision;
                    widget.updatedAt = latestNative.updatedAt;
                    await this.writeWidgetFile(widget);
                    await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
                    this.emit();
                    return widget;
                  }
                  if (attempt < MAX_MERGE_ATTEMPTS - 1) {
                    const latestEvent = [...newEvents].sort((a, b) => b.createdAt - a.createdAt)[0];
                    baseState = cloneJson(latestEvent.state);
                    beforeRev = applied.revision;
                    continue;
                  }
                  console.warn(`[CustomWidgetStore] Exhausted ${MAX_MERGE_ATTEMPTS} setState merge retries for widget "${safeId}" after concurrent action.`);
                }
              }
            }
            if (this.pendingNativeUpdates.delete(safeId)) {
              this.savePendingNativeUpdates();
            }
            widget.state = cloneJson(applied.state);
            widget.timers = cloneJson(applied.timers);
            widget.revision = applied.revision;
            widget.updatedAt = applied.updatedAt;
            await this.writeWidgetFile(widget);
            await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
            this.emit();
            return widget;
          }
        }
      } catch {
        // Fall back to local update + pushToNative if native state update is unavailable.
      }
    }

    if (!this.pendingNativeUpdates.get(safeId)) {
      await this.reconcileFromNativeUnlocked(safeId);
    }
    const latest = this.require(safeId);
    const nextState = mergeJson(latest.state, state);
    return this.updateUnlocked(safeId, { state: nextState });
  }

  async performAction(
    id: string,
    actionId: string,
    sourceId?: string,
    payload?: JsonObject,
  ): Promise<{ widget: CustomWidgetMeta; event: SvgTemplateActionEvent }> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.performActionUnlocked(safeId, actionId, sourceId, payload));
  }

  private async performActionUnlocked(
    safeId: string,
    actionId: string,
    sourceId?: string,
    payload?: JsonObject,
  ): Promise<{ widget: CustomWidgetMeta; event: SvgTemplateActionEvent }> {
    await this.load();
    const widget = this.require(safeId);
    const pendingIncludeState = this.pendingNativeUpdates.get(safeId);
    if (pendingIncludeState !== undefined) {
      const flushed = await this.pushToNative(widget, { includeState: pendingIncludeState });
      if (!flushed) {
        throw new Error(`Could not sync pending changes for widget "${widget.name}" before running "${actionId}".`);
      }
      if (this.pendingNativeUpdates.delete(safeId)) {
        this.savePendingNativeUpdates();
      }
      if (!pendingIncludeState) {
        widget.state = cloneJson(flushed.state);
      }
      widget.timers = cloneJson(flushed.timers);
      widget.revision = flushed.revision;
      widget.updatedAt = flushed.updatedAt;
      await this.writeWidgetFile(widget);
    } else {
      await this.reconcileFromNativeUnlocked(safeId);
      const existing = await this.kit.getTemplateActivity({ activityId: safeId }).catch(() => ({ activity: null }));
      if (!existing.activity || existing.activity.status !== 'active') {
        await this.pushToNative(widget);
      }
    }

    const res = await this.kit.performTemplateAction({
      activityId: safeId,
      actionId,
      ...(sourceId ? { sourceId } : {}),
      ...(payload ? { payload } : {}),
    });

    widget.state = cloneJson(res.activity.state);
    widget.timers = cloneJson(res.activity.timers);
    widget.revision = res.activity.revision;
    widget.updatedAt = res.activity.updatedAt;
    await this.writeWidgetFile(widget);
    await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
    this.emit();
    return { widget, event: res.event };
  }

  async delete(id: string): Promise<void> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.deleteUnlocked(safeId));
  }

  private async deleteUnlocked(safeId: string): Promise<void> {
    await this.load();
    const existing = this.get(safeId);
    if (!existing) return;

    const hasPendingState = this.pendingNativeUpdates.get(safeId) === true;
    const preDeleteNative = !hasPendingState
      ? (await this.kit.getTemplateActivity({ activityId: safeId }).catch(() => ({ activity: null }))).activity
      : null;

    let nativeCleaned = false;
    try {
      await this.kit.endTemplateActivity({ activityId: safeId });
      nativeCleaned = true;
    } catch {
      try {
        const check = await this.kit.getTemplateActivity({ activityId: safeId });
        if (!check.activity || check.activity.status !== 'active') {
          nativeCleaned = true;
        }
      } catch {
        nativeCleaned = false;
      }
    }
    if (!nativeCleaned) {
      this.pendingNativeDeletes.add(safeId);
      try {
        await this.persistPendingNativeDeletesStrict();
      } catch (persistError) {
        this.pendingNativeDeletes.delete(safeId);
        throw persistError;
      }
    }

    const prevWidgets = [...this.widgets];
    try {
      if (!this.useFallbackStorage || this.diskBackedIds.has(safeId)) {
        await this.deleteWidgetDir(safeId);
      }
      this.widgets = this.widgets.filter((w) => w.id !== safeId);
      if (this.useFallbackStorage) {
        this.saveFallbackMap();
      }
    } catch (localError) {
      this.widgets = prevWidgets;
      if (!nativeCleaned && this.pendingNativeDeletes.delete(safeId)) {
        await this.persistPendingNativeDeletesBestEffort();
      }
      if (nativeCleaned) {
        if (!hasPendingState) {
          const postDeleteNative = (
            await this.kit.getTemplateActivity({ activityId: safeId }).catch(() => ({ activity: null }))
          ).activity;
          const authoritativePre = preDeleteNative && preDeleteNative.status === 'active' ? preDeleteNative : null;
          if (authoritativePre && (authoritativePre.revision > existing.revision || authoritativePre.updatedAt > existing.updatedAt)) {
            existing.state = cloneJson(authoritativePre.state);
            existing.timers = cloneJson(authoritativePre.timers);
            existing.revision = Math.max(existing.revision, authoritativePre.revision);
            existing.updatedAt = Math.max(existing.updatedAt, authoritativePre.updatedAt);
          }
          if (postDeleteNative && postDeleteNative.revision > (authoritativePre?.revision ?? existing.revision) + 1) {
            existing.state = cloneJson(postDeleteNative.state);
          }
        }
        const restored = await this.pushToNative(existing, {
          includeState: true,
          isDefault: this.activeId === safeId,
        });
        if (restored) {
          if (this.pendingNativeUpdates.delete(safeId)) {
            this.savePendingNativeUpdates();
          }
          existing.timers = cloneJson(restored.timers);
          existing.revision = restored.revision;
          existing.updatedAt = restored.updatedAt;
          await this.writeWidgetFile(existing).catch(() => undefined);
        } else {
          this.pendingNativeUpdates.set(safeId, true);
          this.savePendingNativeUpdates();
          await this.writeWidgetFile(existing).catch(() => undefined);
        }
      }
      throw localError;
    }

    if (nativeCleaned) {
      if (this.pendingNativeDeletes.delete(safeId)) {
        await this.persistPendingNativeDeletesBestEffort();
      }
      await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
    }

    if (this.pendingNativeUpdates.delete(safeId)) {
      this.savePendingNativeUpdates();
    }
    if (this.pendingActiveId === safeId) {
      this.pendingActiveId = null;
      writeLocalPref(PENDING_ACTIVE_KEY, null);
    }
    this.pendingDemoteIds.delete(safeId);
    if (this.syncedActiveId === safeId) {
      this.syncedActiveId = null;
    }
    if (this.activeId === safeId) {
      const nextActive = this.defaultEligibleWidgets()[0]?.id ?? null;
      this.activeId = nextActive;
      writeLocalPref(ACTIVE_KEY, nextActive);
      if (nextActive) {
        this.pendingDemoteIds.delete(nextActive);
        await this.syncDefaultFlagUnlocked(nextActive, true);
      }
    }
    this.emit();
  }

  async unlinkApp(appId: string): Promise<void> {
    await this.load();
    const linked = this.forApp(appId);
    for (const widget of linked) {
      await this.update(widget.id, { appId: undefined });
    }
  }

  /** Pulls Home Screen widget mutations back into local store when native state is newer. */
  async reconcileFromNative(id?: string): Promise<CustomWidgetMeta[]> {
    return this.enqueueStoreOp(() => this.reconcileFromNativeUnlocked(id));
  }

  private async reconcileFromNativeUnlocked(id?: string): Promise<CustomWidgetMeta[]> {
    await this.load();
    const changed: CustomWidgetMeta[] = [];
    try {
      const records: SvgTemplateActivityRecord[] = id
        ? []
        : (await this.kit.listTemplateActivities()).activities;

      if (id) {
        const single = await this.kit.getTemplateActivity({ activityId: id });
        if (single.activity) records.push(single.activity);
      }

      for (const remote of records) {
        if (remote.status !== 'active') continue;
        const local = this.get(remote.activityId);
        if (!local || this.pendingNativeUpdates.get(local.id) === true) continue;
        if (remote.revision > local.revision || remote.updatedAt > local.updatedAt) {
          local.state = cloneJson(remote.state);
          local.timers = cloneJson(remote.timers);
          local.revision = remote.revision;
          local.updatedAt = remote.updatedAt;
          await this.writeWidgetFile(local);
          changed.push(local);
        }
      }
      if (changed.length) this.emit();
    } catch {
      // Off-device or unavailable plugin store.
    }
    return changed;
  }

  async listPendingEvents(widgetIds?: string[]): Promise<SvgTemplateActionEvent[]> {
    try {
      if (widgetIds && widgetIds.length === 1) {
        const res = await this.kit.listTemplateEvents({ activityId: widgetIds[0], unacknowledgedOnly: true });
        return res.events;
      }
      const res = await this.kit.listTemplateEvents({ unacknowledgedOnly: true });
      if (!widgetIds) return res.events;
      const allowed = new Set(widgetIds);
      return res.events.filter((e) => allowed.has(e.activityId));
    } catch {
      return [];
    }
  }

  async acknowledgeEvents(eventIds: string[], activityId?: string): Promise<void> {
    if (!eventIds.length && !activityId) return;
    try {
      await this.kit.acknowledgeTemplateEvents({
        ...(eventIds.length ? { eventIds } : {}),
        ...(activityId ? { activityId } : {}),
      });
    } catch {
      // Ignore off-device errors.
    }
  }

  resolvePreview(widget: CustomWidgetMeta, nowMs = Date.now()): ResolvedSvgTemplateLayout | null {
    const record = createTemplateActivityRecord(widget.definition, widget.state, {
      activityId: widget.id,
      openUrl: widgetOpenUrl(widget),
      revision: widget.revision,
      updatedAt: widget.updatedAt,
      timers: widget.timers,
    });
    return resolveTemplateSurface(record, 'homeScreen', nowMs);
  }

  /** Used by unit tests to reset in-memory state cleanly. */
  resetMemoryOnly(): void {
    this.widgets = [];
    this.loaded = false;
    this.loading = null;
    this.activeId = readLocalPref(ACTIVE_KEY);
    this.pendingActiveId = readPendingActiveId();
    this.syncedActiveId = null;
    this.pendingDemoteIds.clear();
    this.pendingNativeUpdates = readPendingNativeUpdates();
    this.pendingNativeDeletes = readPendingNativeDeletes();
    this.diskStorageAvailable = false;
    this.diskBackedIds.clear();
    this.mutationQueue = Promise.resolve();
    this.useFallbackStorage = true;
  }
}

export const customWidgetStore = new CustomWidgetStore();
