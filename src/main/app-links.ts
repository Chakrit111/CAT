import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Which session of the Claude desktop app was started by which. The app nests such a session
 * under its parent in its own list, but tells hooks nothing of it, so the pet reads it where the
 * app keeps it: one JSON file per session, `<app data>/claude-code-sessions/<..>/<..>/local_<id>.json`.
 * The file of a session that another one started names that one in `spawnedFrom.sessionId`
 * (seen in the app's records; `parentSessionId` is taken too, which the app's code also uses).
 * A session's `title` is read from there as well, for a parent the pet has not heard from itself.
 *
 * That file is the app's own business and may change: then no session has a parent, and every
 * mouse is a big one, as before.
 */
const FILE_ID = /^(local_[A-Za-z0-9-]{1,64})\.json$/;
const APP_ID = /^local_[A-Za-z0-9-]{1,64}$/;
/** A record much bigger than the app writes is not read. */
const MAX_BYTES = 4 * 1024 * 1024;
/** The folders are looked through again for a session's file at most this often. */
const RESCAN_MS = 5_000;

export class AppLinks {
  private files = new Map<string, string>();
  private scannedAt = 0;
  private readonly known = new Map<string, { parent: string; title: string; mtimeMs: number }>();

  /** @param dir the app's `claude-code-sessions` folder */
  constructor(private readonly dir: string) {}

  /** The app's id of the session that started `appId`; '' if none did, or as long as that is not known. */
  parentOf(appId: string): string {
    return this.known.get(appId)?.parent ?? '';
  }

  /** The session's name in the app's list; '' while that is not known. */
  titleOf(appId: string): string {
    return this.known.get(appId)?.title ?? '';
  }

  /** True once this session's record was looked for: what `parentOf` says about it is then the answer, not a gap. */
  looked(appId: string): boolean {
    return this.lookedFor.has(appId);
  }

  private readonly lookedFor = new Set<string>();

  /**
   * Reads the records of these sessions again where they changed, and those of their parents.
   * Never throws: an unreadable record is a session without a parent.
   */
  async refresh(appIds: readonly string[], now: number): Promise<void> {
    if (appIds.some((id) => !this.files.has(id)) && now - this.scannedAt >= RESCAN_MS) {
      this.scannedAt = now;
      this.files = await this.scan();
    }
    const parents = new Set<string>();
    for (const id of appIds) {
      await this.read(id);
      this.lookedFor.add(id);
      const parent = this.parentOf(id);
      if (parent !== '' && !appIds.includes(parent)) parents.add(parent);
    }
    for (const id of parents) await this.read(id);
  }

  private async read(id: string): Promise<void> {
    const file = this.files.get(id);
    if (!file) return;
    try {
      const { mtimeMs, size } = await stat(file);
      if (this.known.get(id)?.mtimeMs === mtimeMs) return;
      let parent = '';
      let title = '';
      if (size <= MAX_BYTES) {
        const record = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown> | null;
        const from = record?.['spawnedFrom'];
        const named = typeof from === 'object' && from !== null ? (from as Record<string, unknown>)['sessionId'] : record?.['parentSessionId'];
        // A session the user moved out from under its parent stands by itself again.
        const detached = record?.['detached'] === true || record?.['detachedFromParent'] === true;
        if (!detached && typeof named === 'string' && APP_ID.test(named) && named !== id) parent = named;
        if (typeof record?.['title'] === 'string') title = record['title'].replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60);
      }
      this.known.set(id, { parent, title, mtimeMs });
    } catch {
      // Deleted, or caught half written: what was known of it stays until it reads again.
      if (!(await stat(file).catch(() => null))) {
        this.known.delete(id);
        this.files.delete(id);
      }
    }
  }

  /** Every session record, by the session's id. The app files them two folders deep; one and none are looked at too. */
  private async scan(): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const look = async (dir: string, depth: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return; // no such folder: the app is not installed, or keeps its sessions elsewhere now
      }
      for (const entry of entries) {
        const id = entry.isFile() ? FILE_ID.exec(entry.name)?.[1] : undefined;
        if (id) found.set(id, path.join(dir, entry.name));
        else if (entry.isDirectory() && depth < 2) await look(path.join(dir, entry.name), depth + 1);
      }
    };
    await look(this.dir, 0);
    return found;
  }
}
