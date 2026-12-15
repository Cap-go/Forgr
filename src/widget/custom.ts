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
const PENDING_NATIVE_UPDATES_FILE = 'mapp/widgets-pending-updates.json';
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

interface PendingNativeUpdateSnapshot {
  v: number;
  entries: Map<string, boolean>;
}

interface PendingNativeDeleteSnapshot {
  v: number;
  ids: string[];
}

function parsePendingNativeUpdateSnapshot(raw: string | null): PendingNativeUpdateSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) return null;
    if (
      typeof parsed.v === 'number'
      && Number.isInteger(parsed.v)
      && parsed.v >= 0
      && isPlainObject(parsed.entries)
    ) {
      const entries = new Map<string, boolean>();
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (typeof v === 'boolean' && SAFE_WIDGET_ID_RE.test(k)) {
          entries.set(k, v);
        }
      }
      return { v: parsed.v, entries };
    }
    const entries = new Map<string, boolean>();
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean' && SAFE_WIDGET_ID_RE.test(k)) {
        entries.set(k, v);
      }
    }
    return { v: 0, entries };
  } catch {
    return null;
  }
}

function parsePendingNativeDeleteSnapshot(raw: string | null): PendingNativeDeleteSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const filterIds = (items: unknown[]): string[] => {
      const ids: string[] = [];
      for (const item of items) {
        if (typeof item === 'string' && SAFE_WIDGET_ID_RE.test(item)) {
          ids.push(item);
        }
      }
      return ids;
    };
    if (Array.isArray(parsed)) {
      return { v: 0, ids: filterIds(parsed) };
    }
    if (
      isPlainObject(parsed)
      && typeof parsed.v === 'number'
      && Number.isInteger(parsed.v)
      && parsed.v >= 0
      && Array.isArray(parsed.ids)
    ) {
      return { v: parsed.v, ids: filterIds(parsed.ids) };
    }
    return null;
  } catch {
    return null;
  }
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
  private pendingNativeUpdates = new Map<string, boolean>();
  private pendingUpdatesVersion = 0;
  private localUpdatesSnapshotVersion = -1;
  private pendingNativeDeletes = new Set<string>();
  private pendingDeletesVersion = 0;
  private localDeletesSnapshotVersion = -1;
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
    this.initLocalJournals();
  }

  private initLocalJournals(): void {
    const updSnap = parsePendingNativeUpdateSnapshot(readLocalPref(PENDING_NATIVE_UPDATES_KEY));
    this.pendingNativeUpdates = updSnap ? updSnap.entries : new Map<string, boolean>();
    this.pendingUpdatesVersion = updSnap ? updSnap.v : 0;
    this.localUpdatesSnapshotVersion = updSnap ? updSnap.v : -1;

    const delSnap = parsePendingNativeDeleteSnapshot(readLocalPref(PENDING_NATIVE_DELETES_KEY));
    this.pendingNativeDeletes = new Set(delSnap ? delSnap.ids : []);
    this.pendingDeletesVersion = delSnap ? delSnap.v : 0;
    this.localDeletesSnapshotVersion = delSnap ? delSnap.v : -1;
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

  private serializePendingUpdatesPayload(version: number): string {
    return JSON.stringify({ v: version, entries: Object.fromEntries(this.pendingNativeUpdates) });
  }

  private serializePendingDeletesPayload(version: number): string {
    return JSON.stringify({ v: version, ids: [...this.pendingNativeDeletes] });
  }

  private async persistVersionedJournal(
    storageKey: string,
    filePath: string,
    payload: string,
    nextVersion: number,
    options: {
      strict: boolean;
      errorMessage: string;
      onLocalSaved: (version: number) => void;
      onAnySaved: (version: number) => void;
    },
  ): Promise<void> {
    let saved = false;
    let lastError: unknown = null;

    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(storageKey, payload);
        options.onLocalSaved(nextVersion);
        saved = true;
      } catch (error) {
        lastError = error;
      }
    }

    if (!this.useFallbackStorage && (options.strict || this.diskStorageAvailable)) {
      try {
        await this.fs.writeFile({
          path: filePath,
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

    if (saved) {
      options.onAnySaved(nextVersion);
      return;
    }

    if (options.strict) {
      throw lastError ?? new Error(options.errorMessage);
    }
  }

  private async persistPendingNativeUpdates(strict: boolean): Promise<void> {
    const nextVersion = this.pendingUpdatesVersion + 1;
    await this.persistVersionedJournal(
      PENDING_NATIVE_UPDATES_KEY,
      PENDING_NATIVE_UPDATES_FILE,
      this.serializePendingUpdatesPayload(nextVersion),
      nextVersion,
      {
        strict,
        errorMessage: 'Could not persist pending native widget update.',
        onLocalSaved: (version) => {
          this.localUpdatesSnapshotVersion = version;
        },
        onAnySaved: (version) => {
          this.pendingUpdatesVersion = version;
        },
      },
    );
  }

  private persistPendingNativeUpdatesStrict(): Promise<void> {
    return this.persistPendingNativeUpdates(true);
  }

  private persistPendingNativeUpdatesBestEffort(): Promise<void> {
    return this.persistPendingNativeUpdates(false);
  }

  private async commitWidgetUpdateUnlocked(id: string, next: CustomWidgetMeta): Promise<CustomWidgetMeta> {
    const idx = this.widgets.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`No widget with id "${id}". Call list_widgets to see ids.`);
    }
    const prev = this.widgets[idx];
    this.widgets[idx] = next;
    try {
      await this.writeWidgetFile(next);
      return next;
    } catch (error) {
      this.widgets[idx] = prev;
      throw error;
    }
  }

  private assertOwnedUnlocked(safeId: string, expectedAppId?: string): void {
    const widget = this.require(safeId);
    if (expectedAppId !== undefined && widget.appId !== expectedAppId) {
      throw new Error(`Widget "${safeId}" does not belong to this tool.`);
    }
  }

  private async persistPendingNativeDeletes(strict: boolean): Promise<void> {
    const nextVersion = this.pendingDeletesVersion + 1;
    await this.persistVersionedJournal(
      PENDING_NATIVE_DELETES_KEY,
      PENDING_NATIVE_DELETES_FILE,
      this.serializePendingDeletesPayload(nextVersion),
      nextVersion,
      {
        strict,
        errorMessage: 'Could not persist pending native widget deletion.',
        onLocalSaved: (version) => {
          this.localDeletesSnapshotVersion = version;
        },
        onAnySaved: (version) => {
          this.pendingDeletesVersion = version;
        },
      },
    );
  }

  private persistPendingNativeDeletesStrict(): Promise<void> {
    return this.persistPendingNativeDeletes(true);
  }

  private persistPendingNativeDeletesBestEffort(): Promise<void> {
    return this.persistPendingNativeDeletes(false);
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
            const diskDeletes = parsePendingNativeDeleteSnapshot(pendingText);
            if (diskDeletes) {
              if (diskDeletes.v > this.localDeletesSnapshotVersion) {
                this.pendingNativeDeletes = new Set(diskDeletes.ids);
                this.pendingDeletesVersion = diskDeletes.v;
                this.localDeletesSnapshotVersion = diskDeletes.v;
                writeLocalPref(PENDING_NATIVE_DELETES_KEY, this.serializePendingDeletesPayload(diskDeletes.v));
              } else if (diskDeletes.v === this.localDeletesSnapshotVersion) {
                for (const id of diskDeletes.ids) {
                  this.pendingNativeDeletes.add(id);
                }
              } else {
                await this.fs.writeFile({
                  path: PENDING_NATIVE_DELETES_FILE,
                  data: this.serializePendingDeletesPayload(this.pendingDeletesVersion),
                  directory: Directory.Data,
                  encoding: Encoding.UTF8,
                  recursive: true,
                }).catch(() => undefined);
              }
            }
          } catch (error) {
            if (!isNotFoundError(error) && isFilesystemUnavailableError(error) && !this.diskStorageAvailable && this.diskBackedIds.size === 0) {
              this.useFallbackStorage = true;
            }
          }
          if (!this.useFallbackStorage) {
            try {
              const pendingUpdatesFile = await this.fs.readFile({
                path: PENDING_NATIVE_UPDATES_FILE,
                directory: Directory.Data,
                encoding: Encoding.UTF8,
              });
              const updatesText = typeof pendingUpdatesFile.data === 'string'
                ? pendingUpdatesFile.data
                : await pendingUpdatesFile.data.text();
              this.diskStorageAvailable = true;
              const diskUpdates = parsePendingNativeUpdateSnapshot(updatesText);
              if (diskUpdates) {
                if (diskUpdates.v > this.localUpdatesSnapshotVersion) {
                  this.pendingNativeUpdates = new Map(diskUpdates.entries);
                  this.pendingUpdatesVersion = diskUpdates.v;
                  this.localUpdatesSnapshotVersion = diskUpdates.v;
                  writeLocalPref(PENDING_NATIVE_UPDATES_KEY, this.serializePendingUpdatesPayload(diskUpdates.v));
                } else if (diskUpdates.v === this.localUpdatesSnapshotVersion) {
                  for (const [id, includeState] of diskUpdates.entries) {
                    this.pendingNativeUpdates.set(id, Boolean(this.pendingNativeUpdates.get(id)) || includeState);
                  }
                } else {
                  await this.fs.writeFile({
                    path: PENDING_NATIVE_UPDATES_FILE,
                    data: this.serializePendingUpdatesPayload(this.pendingUpdatesVersion),
                    directory: Directory.Data,
                    encoding: Encoding.UTF8,
                    recursive: true,
                  }).catch(() => undefined);
                }
              }
            } catch (error) {
              if (!isNotFoundError(error) && isFilesystemUnavailableError(error) && !this.diskStorageAvailable && this.diskBackedIds.size === 0) {
                this.useFallbackStorage = true;
              }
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
      const persistedStatus = await this.checkPersistedWidgetStatus(staleDeletedId);
      if (persistedStatus === 'present') {
        this.pendingNativeDeletes.delete(staleDeletedId);
        await this.persistPendingNativeDeletesBestEffort();
        continue;
      }
      if (persistedStatus === 'unknown') {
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
    try {
      for (const widget of this.list()) {
        const pendingIncludeState = this.pendingNativeUpdates.get(widget.id);
        const hasPendingUpdate = pendingIncludeState !== undefined;
        const wantsPendingActivate = this.pendingActiveId === widget.id;
        const needsOutboundPush = hasPendingUpdate || wantsPendingActivate;
        let native = await this.pushToNative(widget, {
          includeState: hasPendingUpdate ? pendingIncludeState : false,
          createOnly: !needsOutboundPush,
          isDefault: wantsPendingActivate || widget.id === activeId,
        });
        if (native) {
          if (hasPendingUpdate && this.pendingNativeUpdates.delete(widget.id)) {
            await this.persistPendingNativeUpdatesBestEffort();
          }
          if (native.revision > widget.revision || native.updatedAt > widget.updatedAt) {
            const staged = cloneJson(widget);
            if (!pendingIncludeState) {
              staged.state = cloneJson(native.state);
            }
            staged.timers = cloneJson(native.timers);
            staged.revision = native.revision;
            staged.updatedAt = native.updatedAt;
            try {
              await this.commitWidgetUpdateUnlocked(widget.id, staged);
              adoptedNativeChange = true;
            } catch (error) {
              console.warn(`[CustomWidgetStore] Failed to persist adopted native snapshot for widget "${widget.id}":`, error);
            }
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
          } else if (widget.id === activeId && native.definition.metadata?.isDefault !== true && widget.origin !== 'link') {
            const current = this.get(widget.id) ?? widget;
            const repaired = await this.pushToNative(current, { includeState: false, isDefault: true });
            if (repaired) {
              native = repaired;
              if (repaired.definition.metadata?.isDefault === true) {
                activeWidgetHasDefault = true;
                this.pendingDemoteIds.delete(widget.id);
              }
            }
          } else if (widget.id !== activeId && native.definition.metadata?.isDefault === true) {
            this.pendingDemoteIds.add(widget.id);
          }
        }
      }
      if (activeId && activeWidgetHasDefault && this.pendingDemoteIds.size > 0) {
        await this.flushPendingDemotesUnlocked(activeId);
      }
      this.syncedActiveId = activeId && activeWidgetHasDefault && this.pendingDemoteIds.size === 0 ? activeId : null;
    } finally {
      if (adoptedNativeChange) {
        this.emit();
      }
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
      let widget = this.get(safeId);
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
        } else if (this.activeId === safeId) {
          this.pendingActiveId = safeId;
          writeLocalPref(PENDING_ACTIVE_KEY, safeId);
        }
        this.syncedActiveId = null;
        return;
      }
      nativeUpdated = true;
      if (this.pendingNativeUpdates.delete(safeId)) {
        await this.persistPendingNativeUpdatesBestEffort();
      }
      if (isDefault && this.pendingActiveId === safeId) {
        this.pendingActiveId = null;
        writeLocalPref(PENDING_ACTIVE_KEY, null);
      }
      if (!isDefault) {
        this.pendingDemoteIds.delete(safeId);
      }
      const staged = cloneJson(widget);
      if (!includeState) {
        staged.state = cloneJson(native.state);
      }
      staged.timers = cloneJson(native.timers);
      staged.revision = native.revision;
      staged.updatedAt = native.updatedAt;
      widget = await this.commitWidgetUpdateUnlocked(safeId, staged);
      if (isDefault && this.activeId === safeId && this.pendingDemoteIds.size === 0) {
        this.syncedActiveId = safeId;
      }
    } catch (error) {
      console.warn(`[CustomWidgetStore] Failed to sync default flag (${isDefault}) for widget "${safeId}":`, error);
      if (!nativeUpdated) {
        if (!isDefault) {
          this.pendingDemoteIds.add(safeId);
        } else if (this.activeId === safeId) {
          this.pendingActiveId = safeId;
          writeLocalPref(PENDING_ACTIVE_KEY, safeId);
        }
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
    let target = this.require(safeId);
    const previousId = this.getActiveId();
    if (previousId === target.id && this.syncedActiveId === target.id && this.pendingDemoteIds.size === 0) {
      if (this.pendingActiveId !== null) {
        this.pendingActiveId = null;
        writeLocalPref(PENDING_ACTIVE_KEY, null);
      }
      return target;
    }

    const includeState = this.pendingNativeUpdates.get(safeId) === true;
    const nativeTarget = await this.pushToNative(target, { includeState, isDefault: true });
    if (!nativeTarget) {
      throw new Error(`Could not activate widget "${target.name}" on the Home Screen.`);
    }

    if (this.pendingNativeUpdates.delete(safeId)) {
      await this.persistPendingNativeUpdatesBestEffort();
    }
    this.activeId = target.id;
    writeLocalPref(ACTIVE_KEY, target.id);
    this.pendingActiveId = null;
    writeLocalPref(PENDING_ACTIVE_KEY, null);
    if (previousId && previousId !== target.id) {
      this.pendingDemoteIds.add(previousId);
    }
    this.syncedActiveId = null;
    const stagedTarget = cloneJson(target);
    if (!includeState) {
      stagedTarget.state = cloneJson(nativeTarget.state);
    }
    stagedTarget.timers = cloneJson(nativeTarget.timers);
    stagedTarget.revision = nativeTarget.revision;
    stagedTarget.updatedAt = nativeTarget.updatedAt;
    target = await this.commitWidgetUpdateUnlocked(safeId, stagedTarget);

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
        await this.persistPendingNativeUpdatesBestEffort();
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
      const prevPendingUpdate = this.pendingNativeUpdates.get(widget.id);
      const prevPendingActive = this.pendingActiveId;
      this.pendingNativeUpdates.set(widget.id, true);
      if (shouldActivate) {
        this.pendingActiveId = widget.id;
        writeLocalPref(PENDING_ACTIVE_KEY, widget.id);
      } else if (this.pendingActiveId === widget.id) {
        this.pendingActiveId = null;
        writeLocalPref(PENDING_ACTIVE_KEY, null);
      }
      try {
        await this.persistPendingNativeUpdatesStrict();
      } catch (persistError) {
        if (prevPendingUpdate === undefined) this.pendingNativeUpdates.delete(widget.id);
        else this.pendingNativeUpdates.set(widget.id, prevPendingUpdate);
        this.pendingActiveId = prevPendingActive;
        writeLocalPref(PENDING_ACTIVE_KEY, prevPendingActive);
        throw persistError;
      }
    }
    this.emit();
    return widget;
  }

  async update(id: string, patch: UpdateCustomWidgetPatch): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.updateUnlocked(safeId, patch));
  }

  private async updateUnlocked(
    safeId: string,
    patch: UpdateCustomWidgetPatch,
    options?: { skipReconcile?: boolean },
  ): Promise<CustomWidgetMeta> {
    await this.load();
    const hasExplicitState = patch.state !== undefined;
    const hasPendingState = this.pendingNativeUpdates.get(safeId) === true;
    const includeState = hasExplicitState || hasPendingState;
    if (!includeState && !options?.skipReconcile) {
      await this.reconcileFromNativeUnlocked(safeId);
    }
    const existingWidget = this.require(safeId);
    const staged = cloneJson(existingWidget);
    if (patch.name !== undefined && patch.name.trim()) staged.name = patch.name.trim().slice(0, 40);
    if (patch.emoji !== undefined && patch.emoji.trim()) staged.emoji = patch.emoji.trim();
    if (patch.color !== undefined) staged.color = normalizeHexColor(patch.color, staged.color);
    if (patch.description !== undefined) staged.description = patch.description.trim();
    if (patch.size !== undefined) staged.size = normalizeWidgetSize(patch.size, staged.size);
    if ('appId' in patch) {
      if (patch.appId) staged.appId = patch.appId;
      else delete staged.appId;
    }
    if (patch.backgroundColor !== undefined) staged.backgroundColor = normalizeHexColor(patch.backgroundColor, staged.backgroundColor);
    if (patch.definition !== undefined) staged.definition = cloneJson(patch.definition);
    if (hasExplicitState) staged.state = cloneJson(patch.state!);
    staged.updatedAt = Date.now();
    staged.revision += 1;

    const reconciled = createTemplateActivityRecord(staged.definition, staged.state, {
      activityId: staged.id,
      openUrl: widgetOpenUrl(staged),
      revision: staged.revision,
      updatedAt: staged.updatedAt,
      timers: staged.timers,
    });
    staged.timers = reconciled.timers;
    let widget = await this.commitWidgetUpdateUnlocked(safeId, staged);

    const wantsPendingActivate = this.pendingActiveId === widget.id;
    const native = await this.pushToNative(widget, {
      includeState,
      ...(wantsPendingActivate ? { isDefault: true } : {}),
    });
    if (native) {
      if (this.pendingNativeUpdates.delete(widget.id)) {
        await this.persistPendingNativeUpdatesBestEffort();
      }
      const postNative = cloneJson(widget);
      if (!includeState) {
        postNative.state = cloneJson(native.state);
      }
      postNative.timers = cloneJson(native.timers);
      postNative.revision = native.revision;
      postNative.updatedAt = native.updatedAt;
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
      widget = await this.commitWidgetUpdateUnlocked(widget.id, postNative);
      if (wantsPendingActivate) {
        await this.flushPendingDemotesUnlocked(widget.id);
        this.syncedActiveId = this.pendingDemoteIds.size === 0 ? widget.id : null;
      }
    } else {
      const prevPendingUpdate = this.pendingNativeUpdates.get(widget.id);
      const nextIncludeState = Boolean(prevPendingUpdate) || includeState;
      this.pendingNativeUpdates.set(widget.id, nextIncludeState);
      try {
        await this.persistPendingNativeUpdatesStrict();
      } catch (persistError) {
        if (prevPendingUpdate === undefined) this.pendingNativeUpdates.delete(widget.id);
        else this.pendingNativeUpdates.set(widget.id, prevPendingUpdate);
        throw persistError;
      }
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
      return this.updateUnlocked(safeId, spec as UpdateCustomWidgetPatch, {
        skipReconcile: Boolean(options?.reconcileBeforeRead),
      });
    });
  }

  /** Runs an atomic read-modify-update inside the store-wide mutation queue. */
  async updateWith(
    id: string,
    builder: (existing: CustomWidgetMeta) => UpdateCustomWidgetPatch,
    options?: { reconcileBeforeRead?: boolean },
  ): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(async () => {
      await this.load();
      if (options?.reconcileBeforeRead && this.get(safeId) && this.pendingNativeUpdates.get(safeId) !== true) {
        await this.reconcileFromNativeUnlocked(safeId);
      }
      const existing = this.require(safeId);
      const patch = builder(cloneJson(existing));
      return this.updateUnlocked(safeId, patch, {
        skipReconcile: Boolean(options?.reconcileBeforeRead),
      });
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
  async setState(
    id: string,
    state: SvgTemplateState,
    merge = true,
    options?: { expectedAppId?: string },
  ): Promise<CustomWidgetMeta> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.setStateUnlocked(safeId, state, merge, options?.expectedAppId));
  }

  private async setStateUnlocked(
    safeId: string,
    state: SvgTemplateState,
    merge = true,
    expectedAppId?: string,
  ): Promise<CustomWidgetMeta> {
    await this.load();
    this.assertOwnedUnlocked(safeId, expectedAppId);
    let widget = this.require(safeId);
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
                      await this.persistPendingNativeUpdatesBestEffort();
                    }
                    const staged = cloneJson(widget);
                    staged.state = cloneJson(latestNative.state);
                    staged.timers = cloneJson(latestNative.timers);
                    staged.revision = latestNative.revision;
                    staged.updatedAt = latestNative.updatedAt;
                    widget = await this.commitWidgetUpdateUnlocked(safeId, staged);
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
              await this.persistPendingNativeUpdatesBestEffort();
            }
            const staged = cloneJson(widget);
            staged.state = cloneJson(applied.state);
            staged.timers = cloneJson(applied.timers);
            staged.revision = applied.revision;
            staged.updatedAt = applied.updatedAt;
            widget = await this.commitWidgetUpdateUnlocked(safeId, staged);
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
    options?: { expectedAppId?: string },
  ): Promise<{ widget: CustomWidgetMeta; event: SvgTemplateActionEvent }> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.performActionUnlocked(safeId, actionId, sourceId, payload, options?.expectedAppId));
  }

  private async performActionUnlocked(
    safeId: string,
    actionId: string,
    sourceId?: string,
    payload?: JsonObject,
    expectedAppId?: string,
  ): Promise<{ widget: CustomWidgetMeta; event: SvgTemplateActionEvent }> {
    await this.load();
    this.assertOwnedUnlocked(safeId, expectedAppId);
    let widget = this.require(safeId);
    const pendingIncludeState = this.pendingNativeUpdates.get(safeId);
    if (pendingIncludeState !== undefined) {
      const flushed = await this.pushToNative(widget, { includeState: pendingIncludeState });
      if (!flushed) {
        throw new Error(`Could not sync pending changes for widget "${widget.name}" before running "${actionId}".`);
      }
      if (this.pendingNativeUpdates.delete(safeId)) {
        await this.persistPendingNativeUpdatesBestEffort();
      }
      const staged = cloneJson(widget);
      if (!pendingIncludeState) {
        staged.state = cloneJson(flushed.state);
      }
      staged.timers = cloneJson(flushed.timers);
      staged.revision = flushed.revision;
      staged.updatedAt = flushed.updatedAt;
      widget = await this.commitWidgetUpdateUnlocked(safeId, staged);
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

    const stagedAfter = cloneJson(widget);
    stagedAfter.state = cloneJson(res.activity.state);
    stagedAfter.timers = cloneJson(res.activity.timers);
    stagedAfter.revision = res.activity.revision;
    stagedAfter.updatedAt = res.activity.updatedAt;
    widget = await this.commitWidgetUpdateUnlocked(safeId, stagedAfter);
    await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
    this.emit();
    return { widget, event: res.event };
  }

  private async tryEndNativeActivityUnlocked(safeId: string): Promise<boolean> {
    try {
      await this.kit.endTemplateActivity({ activityId: safeId });
      return true;
    } catch {
      try {
        const check = await this.kit.getTemplateActivity({ activityId: safeId });
        return !check.activity || check.activity.status !== 'active';
      } catch {
        return false;
      }
    }
  }

  private async checkPersistedWidgetStatus(safeId: string): Promise<'present' | 'missing' | 'unknown'> {
    if (this.useFallbackStorage) {
      if (this.loadFallbackMap().some((w) => w.id === safeId)) {
        return 'present';
      }
      if (!this.diskBackedIds.has(safeId)) {
        return 'missing';
      }
    }
    try {
      const file = await this.fs.readFile({
        path: widgetPath(safeId),
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      });
      const text = typeof file.data === 'string' ? file.data : await file.data.text();
      return text ? 'present' : 'unknown';
    } catch (error) {
      return isNotFoundError(error) ? 'missing' : 'unknown';
    }
  }

  async delete(id: string, options?: { expectedAppId?: string }): Promise<void> {
    const safeId = assertSafeWidgetId(id);
    return this.enqueueStoreOp(() => this.deleteUnlocked(safeId, options?.expectedAppId));
  }

  private async deleteUnlocked(safeId: string, expectedAppId?: string): Promise<void> {
    await this.load();
    const existing = this.get(safeId);
    if (!existing) return;
    if (expectedAppId !== undefined && existing.appId !== expectedAppId) {
      throw new Error(`Widget "${safeId}" does not belong to this tool.`);
    }

    // Strict WAL ordering: require a durable delete journal before touching local storage or
    // ending the native activity so failed writes never reset running native Focus Timers.
    this.pendingNativeDeletes.add(safeId);
    try {
      await this.persistPendingNativeDeletesStrict();
    } catch (error) {
      this.pendingNativeDeletes.delete(safeId);
      throw error;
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
      const localStatus = await this.checkPersistedWidgetStatus(safeId);
      if (localStatus === 'present') {
        this.widgets = prevWidgets;
        if (this.pendingNativeDeletes.delete(safeId)) {
          await this.persistPendingNativeDeletesBestEffort();
        }
        throw localError;
      }
      if (localStatus === 'unknown') {
        this.widgets = prevWidgets;
        throw localError;
      }
      // Partial rmdir removed widget.json before failing on the folder: keep memory aligned
      // with disk and finish native + active-widget cleanup cleanly without throwing a false error.
      console.warn(`[CustomWidgetStore] Widget "${safeId}" data removed, but directory cleanup failed:`, localError);
      this.widgets = this.widgets.filter((w) => w.id !== safeId);
      this.diskBackedIds.delete(safeId);
    }

    const nativeCleaned = await this.tryEndNativeActivityUnlocked(safeId);
    if (nativeCleaned) {
      if (this.pendingNativeDeletes.delete(safeId)) {
        await this.persistPendingNativeDeletesBestEffort();
      }
      await this.kit.reloadWidgets({ kind: CUSTOM_WIDGET_KIND }).catch(() => undefined);
    }

    if (this.pendingNativeUpdates.delete(safeId)) {
      await this.persistPendingNativeUpdatesBestEffort();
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
          const staged = cloneJson(local);
          staged.state = cloneJson(remote.state);
          staged.timers = cloneJson(remote.timers);
          staged.revision = remote.revision;
          staged.updatedAt = remote.updatedAt;
          try {
            const saved = await this.commitWidgetUpdateUnlocked(local.id, staged);
            changed.push(saved);
          } catch (error) {
            console.warn(`[CustomWidgetStore] Failed to persist reconciled snapshot for widget "${local.id}":`, error);
          }
        }
      }
    } catch {
      // Off-device or unavailable plugin store.
    } finally {
      if (changed.length) this.emit();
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

  async acknowledgeEvents(eventIds: string[], activityId?: string): Promise<boolean> {
    if (!eventIds.length && !activityId) return true;
    try {
      await this.kit.acknowledgeTemplateEvents({
        ...(eventIds.length ? { eventIds } : {}),
        ...(activityId ? { activityId } : {}),
      });
      return true;
    } catch {
      return false;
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
    this.initLocalJournals();
    this.diskStorageAvailable = false;
    this.diskBackedIds.clear();
    this.mutationQueue = Promise.resolve();
    this.useFallbackStorage = true;
  }
}

export const customWidgetStore = new CustomWidgetStore();
