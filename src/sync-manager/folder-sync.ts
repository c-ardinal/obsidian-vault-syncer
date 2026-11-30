import type { SyncContext } from "./context";
import { CtxState } from "./context-state";
import { makeLocalFolder, removeLocalFolderIfEmpty, shouldIgnore } from "./file-utils";
import { pathKey, windowsNameProblem } from "./path-collision";
import { alignFolderSpelling, saveLocalIndex } from "./state";

/**
 * The folder tree, mirrored between the devices (clouds that keep folders as
 * items of their own: Google Drive).
 *
 * Notes carry their folders with them, but a folder that holds no note did not
 * sync at all: an empty folder made on one device never reached the others, a
 * folder renamed or moved stayed at its old place too (looked like a copy), and
 * a deleted folder stayed elsewhere as an empty shell.
 *
 * This device remembers the vault's cloud folders by id (`known`: id -> path).
 * That is the common base of a three-way comparison:
 *  - a cloud folder whose id is new, or whose path changed, is made here (a
 *    rename or move also takes the old place away here, once empty);
 *  - a known folder gone from the cloud is taken away here, once empty
 *    (`gone`, after the notes inside were pulled away);
 *  - a folder here that the cloud does not have and that is not known was made
 *    here: the push creates it (scan, vault event);
 *  - a known folder no longer here was deleted here: the push deletes it.
 *
 * Folders are only taken away when empty: a note still inside (not synced yet)
 * keeps its folder, and the push brings the folder back to the cloud with it.
 * Both maps are saved with the local index. Until the first listing
 * (`known` undefined) nothing is mirrored.
 */
interface FolderState {
    known: Map<string, string>;
    /**
     * Places of folders that left the cloud (deleted, renamed, moved), taken away
     * here once empty: path -> id of the folder moved away ("" when deleted)
     */
    gone: Map<string, string>;
    /** Folder moves here not pushed yet: new path -> id of the cloud folder moved */
    moves: Map<string, string>;
    /**
     * Folders no longer known at their path, another one found there (id -> path):
     * deleted in the cloud, or moved away and not pulled yet. Followed from there
     * when they arrive elsewhere.
     */
    displaced: Map<string, string>;
    /**
     * Known cloud folders not made here: out of the sync on this device when they
     * arrived, or a file had their name (or a parent's) here. Not missing here (deleted), made by the scan once in the sync again.
     * Without it, a folder first seen while left out and then let in was taken for
     * one deleted here, and the push deleted it on every device.
     */
    notMade: Set<string>;
    /**
     * Folders that left the cloud with known folders inside (trashed, or moved out
     * of the vault). Drive reports only the top folder when one comes back (restored,
     * moved in again): the folders inside are listed then. Without it, the empty
     * folders inside never came back here.
     */
    departed: Set<string>;
    /**
     * The whole tree is to be listed (the change feed restarted from a new cursor:
     * folder changes before it are not in the feed). Saved, and cleared only once a
     * listing succeeded: a listing that failed was never tried again, the next sync
     * found the tree known and the new cursor saved.
     */
    listingOwed?: boolean;
    /** Changed since the local index was last saved (not saved itself) */
    changed?: boolean;
}

const state = new CtxState<FolderState>("cloudFolders", "Cloud folders of the vault (id -> path) and folders to take away here");

/** Whether this cloud keeps folders as items (the folder tree is mirrored) */
export function mirrorsFolders(ctx: Pick<SyncContext, "adapter">): boolean {
    return typeof ctx.adapter.listFolders === "function";
}

/**
 * Folders outside the sync: hidden ones (config folder), those left out by
 * settings and those under a name this system cannot store, with everything
 * inside them. A rule can leave out a folder but not
 * its subfolders (`Pictures.png` by the media toggle, not `Pictures.png/Empty`):
 * the scan does not go into a left-out folder, so a subfolder judged alone was
 * taken for one deleted here, and the push deleted it in the cloud.
 */
function outOfScope(ctx: SyncContext, path: string): boolean {
    const parts = path.split("/");
    if (parts.some((part) => part.startsWith("."))) return true;
    // A name this system cannot store (made on macOS/Linux/iOS): left in the cloud
    // only, as such a note is. Made here, the error stopped every sync at that page.
    if (ctx.windowsNameRules && windowsNameProblem(path)) return true;
    for (let i = 1; i <= parts.length; i++) if (shouldIgnore(ctx, parts.slice(0, i).join("/"))) return true;
    return false;
}

export function restoreCloudFolders(ctx: object, saved: unknown): void {
    const s = saved as { known?: unknown; gone?: unknown } | undefined;
    if (!s || typeof s !== "object" || !s.known || typeof s.known !== "object") {
        state.delete(ctx);
        return;
    }
    const known = new Map<string, string>();
    for (const [id, path] of Object.entries(s.known as Record<string, unknown>)) {
        if (typeof path === "string" && path) known.set(id, path);
    }
    const gone = new Map<string, string>();
    if (s.gone && typeof s.gone === "object") {
        for (const [path, id] of Object.entries(s.gone as Record<string, unknown>)) if (typeof id === "string") gone.set(path, id);
    }
    const moves = new Map<string, string>();
    const savedMoves = (s as { moves?: unknown }).moves;
    if (savedMoves && typeof savedMoves === "object") {
        for (const [to, id] of Object.entries(savedMoves as Record<string, unknown>)) if (typeof id === "string") moves.set(to, id);
    }
    const displaced = new Map<string, string>();
    const savedDisplaced = (s as { displaced?: unknown }).displaced;
    if (savedDisplaced && typeof savedDisplaced === "object") {
        for (const [id, path] of Object.entries(savedDisplaced as Record<string, unknown>)) if (typeof path === "string") displaced.set(id, path);
    }
    const savedNotMade = (s as { notMade?: unknown }).notMade;
    const notMade = new Set(Array.isArray(savedNotMade) ? savedNotMade.filter((id): id is string => typeof id === "string") : []);
    const savedDeparted = (s as { departed?: unknown }).departed;
    const departed = new Set(Array.isArray(savedDeparted) ? savedDeparted.filter((id): id is string => typeof id === "string") : []);
    state.set(ctx, { known, gone, moves, displaced, notMade, departed, listingOwed: (s as { listingOwed?: unknown }).listingOwed === true });
}

export function cloudFoldersSnapshot(
    ctx: object,
):
    | {
          known: Record<string, string>;
          gone: Record<string, string>;
          moves: Record<string, string>;
          displaced: Record<string, string>;
          notMade: string[];
          departed: string[];
          listingOwed?: true;
      }
    | undefined {
    const s = state.get(ctx);
    if (!s) return undefined;
    const pending = (ctx as { pendingFolderMoves?: Map<string, string> }).pendingFolderMoves;
    for (const to of [...s.moves.keys()]) if (!pending?.has(to)) s.moves.delete(to);
    return { known: Object.fromEntries(s.known), gone: Object.fromEntries(s.gone), moves: Object.fromEntries(s.moves), displaced: Object.fromEntries(s.displaced),
        notMade: [...s.notMade],
        departed: [...s.departed],
        ...(s.listingOwed ? { listingOwed: true as const } : {}),
    };
}

/**
 * A folder moved here (vault event): remember which cloud folder it is, the one
 * known at the old place now. The push moves that folder, by its id.
 */
export function noteLocalFolderMove(ctx: object, oldPath: string, newPath: string): void {
    const s = state.get(ctx);
    if (!s) return;
    const carried = s.moves.get(oldPath);
    s.moves.delete(oldPath);
    // A place the cloud folder just left (made at its new place by a pull, the old
    // one not taken away yet): the same folder, moved again here. Made new at the
    // new place it was a copy of the folder moved by the other device.
    // Inside a folder moved here before (not pushed yet): the cloud has it under the
    // old place of that folder. Not found, the push made a new folder here and left
    // the one moved with the parent behind (with the folders inside it).
    // Followed up the chain (each one's old place inside another moved folder), the
    // innermost move first: a folder renamed inside a renamed one is under the
    // inner one's old name in the outer one's old place.
    let inCloud = oldPath;
    const pending = [...((ctx as { pendingFolderMoves?: Map<string, string> }).pendingFolderMoves ?? [])].sort(
        (x, y) => y[0].length - x[0].length,
    );
    for (let step = 0; step <= pending.length; step++) {
        const via = pending.find(([to]) => inCloud.startsWith(to + "/"));
        if (!via) break;
        inCloud = via[1] + inCloud.slice(via[0].length);
    }
    const id = carried ?? [...s.known].find(([, p]) => p === inCloud)?.[0] ?? (s.gone.get(oldPath) || undefined);
    if (id) s.moves.set(newPath, id);
    // Folders moved earlier into the moved folder move along
    for (const [to, sub] of [...s.moves]) {
        if (to.startsWith(oldPath + "/")) {
            s.moves.delete(to);
            s.moves.set(newPath + to.slice(oldPath.length), sub);
        }
    }
    // So do the folders inside that left the cloud and are not removed here yet (a
    // pull followed their move or deletion right before): left at the old path, the
    // mark missed them and they stayed in the moved folder (pushed again as new)
    for (const [old, gid] of [...s.gone]) {
        if (old.startsWith(oldPath + "/")) {
            s.gone.delete(old);
            s.gone.set(newPath + old.slice(oldPath.length), gid);
        }
    }
    s.changed = true;
}

/**
 * Whether this device knows the cloud folder `id` at `path` (undefined: no folder
 * tree known). A folder deleted here is removed in the cloud only when it is the
 * one known there: a folder another device moved or made there since is another.
 */
export function knowsCloudFolderAt(ctx: SyncContext, id: string, path: string): boolean | undefined {
    const s = state.get(ctx);
    if (!s) return undefined;
    const at = s.known.get(id);
    return at !== undefined && keyOf(ctx, at) === keyOf(ctx, path);
}

/** The cloud folder a pending folder move here takes (see noteLocalFolderMove) */
export function movedFolderId(ctx: object, newPath: string): string | undefined {
    return state.get(ctx)?.moves.get(newPath);
}

/** Forget the folder tree (the indexes were reset): the next sync lists it anew */
export function forgetCloudFolders(ctx: object): void {
    state.delete(ctx);
}

function keyOf(ctx: SyncContext, path: string): string {
    return ctx.caseInsensitiveFs ? pathKey(path) : path;
}

/** Whether a cloud folder is known at this path (false too when no tree is known) */
export function knowsCloudFolderPath(ctx: object, path: string): boolean {
    const s = state.get(ctx);
    if (!s) return false;
    const key = (p: string) => ((ctx as { caseInsensitiveFs?: boolean }).caseInsensitiveFs ? pathKey(p) : p);
    return [...s.known.values()].some((p) => key(p) === key(path));
}

/** The folders inside a folder here (any depth, in the sync), outer ones first */
export async function localFoldersUnder(ctx: SyncContext, folder: string): Promise<string[]> {
    if (!mirrorsFolders(ctx)) return [];
    const out: string[] = [];
    const walk = async (dir: string) => {
        const { folders } = await ctx.vault.list(dir);
        for (const f of folders) {
            if (outOfScope(ctx, f)) continue;
            out.push(f);
            await walk(f);
        }
    };
    await walk(folder);
    return out;
}

/** Paths of the cloud folders this device knows (undefined: not listed yet) */
export function knownCloudFolders(ctx: SyncContext): Set<string> | undefined {
    const s = state.get(ctx);
    if (!s) return undefined;
    return new Set([...s.known.values()].map((p) => keyOf(ctx, p)));
}

/** The known cloud folders inside a folder (any depth) */
export function knownCloudFoldersUnder(ctx: object, folder: string): string[] {
    const s = state.get(ctx);
    if (!s) return [];
    return [...s.known.values()].filter((p) => p.startsWith(folder + "/"));
}

/**
 * Whether a folder arriving here waits for a local change around it (made by the
 * push of that change instead). A folder that comes into one deleted here from
 * outside it (made there, or moved in, by another device meanwhile) is made, as a
 * note new there is pulled: the folder deleted here then exists again, and the
 * push does not remove it from the cloud with that folder in it (its other folders
 * and deleted notes still go).
 */
function waitsForLocalChange(ctx: SyncContext, path: string, before: string | undefined): boolean {
    if (!localChangePending(ctx, path)) return false;
    const deletedHere = (p: string) => [...ctx.deletedFolders].some((d) => p === d || p.startsWith(d + "/"));
    if (before !== undefined && deletedHere(before)) return true;
    for (const [to, from] of ctx.pendingFolderMoves) {
        // A new folder where one was moved away from here: another one, made there
        // by another device (the moved one is known). Waiting, it was never made.
        if (from === path && before === undefined) continue;
        if (to === path || from === path || from.startsWith(path + "/") || path.startsWith(from + "/")) return true;
    }
    for (const d of ctx.deletedFolders) if (d.startsWith(path + "/")) return true;
    return false;
}

/** Whether a local change waits to be pushed for this folder or one around it */
function localChangePending(ctx: SyncContext, path: string): boolean {
    const under = (p: string) => p === path || p.startsWith(path + "/") || path.startsWith(p + "/");
    for (const p of ctx.deletedFolders) if (under(p)) return true;
    for (const [to, from] of ctx.pendingFolderMoves) if (under(from) || to === path) return true;
    return false;
}

function renamedInCaseOnly(ctx: SyncContext, before: string | undefined, path: string): boolean {
    return !!ctx.caseInsensitiveFs && before !== undefined && before !== path && keyOf(ctx, before) === keyOf(ctx, path);
}

/**
 * A cloud folder is at `path` (new id, or an id known at another path). `ours`: put
 * there by this device's push, from the folder here: one missing here now was
 * deleted since (its event still on its way), and is not made again.
 */
async function arrive(ctx: SyncContext, s: FolderState, id: string, path: string, ours = false): Promise<boolean> {
    if (s.known.get(id) === path) return false;
    const wasDisplaced = !s.known.has(id) && s.displaced.has(id);
    const before = s.known.get(id) ?? s.displaced.get(id);
    s.displaced.delete(id);
    /** [id, new path, old path] of the known folders inside, moved with it */
    const moved: [string, string, string][] = [];
    if (before) {
        // Folders known under the old place moved with it (Drive reports the top one
        // only). A folder pushed out of its place took its own subfolders along
        // (displaced with it): the folders under that place now belong to the one
        // that took it (two folders swapped through a temporary name).
        for (const [subId, subPath] of wasDisplaced ? s.displaced : s.known) {
            if (subId !== id && subPath.startsWith(before + "/")) {
                moved.push([subId, path + subPath.slice(before.length), subPath]);
            }
        }
    }
    const places: [string, string][] = [[id, path], ...moved.map(([i, p]): [string, string] => [i, p])];
    const from = new Map<string, string | undefined>([[id, before], ...moved.map(([i, , o]): [string, string] => [i, o])]);
    for (const [placeId, p] of places) {
        // A file here holds its name (a note replaced by a folder of that name, its
        // deletion later in this pull): made once the file is gone
        if (outOfScope(ctx, p) || (await fileInTheWay(ctx, p))) {
            s.notMade.add(placeId);
            continue;
        }
        // Ours: the folder is here (put there from it); the ones inside moved with it
        // as they were here (one not made here stays so)
        if (ours) {
            if (placeId === id) s.notMade.delete(placeId);
            // Not in the folder here (it was elsewhere here: another device moved the
            // same folder, and a pull put this one at that move's place): made once
            // the pull is done. Taken as here, it was lost here.
            else if (!(await ctx.vault.exists(p))) s.notMade.add(placeId);
            continue;
        }
        // Waiting: not made here yet. Made once the change is pushed (at its place
        // then), as a folder let in is. Taken as made, it was never made here (a
        // folder made inside by another device before this one's move of it).
        if (waitsForLocalChange(ctx, p, from.get(placeId))) {
            s.notMade.add(placeId);
            continue;
        }
        s.notMade.delete(placeId);
        // Made first, then known: an app killed in between finds a folder it does not
        // know (pushed again, a no-op), never a known one missing (deleted in the cloud)
        if (await makeLocalFolder(ctx, p)) await ctx.log(`[Folders] Made folder from the cloud: ${p}`, "debug");
        // Renamed in letter case only: on a case-insensitive disk the folder is there
        // under its old spelling (a folder with notes follows their renames, an
        // empty one only this)
        else if (renamedInCaseOnly(ctx, from.get(placeId), p)) await alignFolderSpelling(ctx, p + "/");
    }
    s.changed = true;
    const placeIds = new Set(places.map(([i]) => i));
    for (const [subId, p] of places) {
        // One cloud folder per path: another one known there was deleted in the
        // cloud, or moved away (not pulled yet). Kept, a move here took it and made
        // a new folder. Followed from here should it arrive elsewhere, with the
        // folders known inside it (not those moved here with this one).
        for (const [other, at] of [...s.known]) {
            if (other !== subId && keyOf(ctx, at) === keyOf(ctx, p)) {
                for (const [inner, innerPath] of [...s.known]) {
                    if (inner === other || (!placeIds.has(inner) && innerPath.startsWith(at + "/"))) {
                        s.known.delete(inner);
                        s.displaced.set(inner, innerPath);
                    }
                }
            }
        }
        s.displaced.delete(subId);
        s.known.set(subId, p);
        s.gone.delete(p);
    }
    const left = new Map<string, string>([[before ?? "", id], ...moved.map(([i, , o]): [string, string] => [o, i])]);
    // The old places go (each one: a folder kept for a note still to push there
    // does not keep the empty folders inside it). A creation of the old place not
    // pushed yet (it failed) is done: pushed now it brought the folder back there.
    if (before && keyOf(ctx, before) !== keyOf(ctx, path)) {
        for (const old of [before, ...moved.map(([, , o]) => o)]) {
            s.gone.set(old, left.get(old) ?? "");
            ctx.dirtyPaths.delete(old);
            // Inside a folder moved here (not pushed yet): here it is at the moved
            // place. Left there, it stayed as a copy of the folder made at its new place.
            const here = movedHere(ctx, old);
            if (here !== old) s.gone.set(here, left.get(old) ?? "");
        }
    }
    return true;
}

/** A folder this device deleted in the cloud (with the folders inside): no longer known */
export function forgetFolderInCloud(ctx: SyncContext, id: string): void {
    const s = state.get(ctx);
    const path = s?.known.get(id);
    if (!s || path === undefined) return;
    for (const [subId, subPath] of [...s.known]) {
        if (subId === id || subPath.startsWith(path + "/")) {
            s.known.delete(subId);
            s.notMade.delete(subId);
        }
    }
}

/**
 * Folders this device made, found or moved in the cloud (path -> id), known from
 * now on. A folder known at another place was moved (by this push, or by another
 * device and found here by its new name): followed as when the change feed tells.
 */
export async function noteFoldersInCloud(ctx: SyncContext, ids: Record<string, string> | void): Promise<void> {
    const s = state.get(ctx);
    if (!s || !ids) return;
    const byDepth = Object.entries(ids).sort((a, b) => a[0].split("/").length - b[0].split("/").length);
    for (const [path, id] of byDepth) {
        if (path) await arrive(ctx, s, id, path, true);
    }
    await saveIfChanged(ctx, s);
}

/**
 * Where a cloud folder is here, through the folder moves not pushed yet: each one
 * after the one it was made in (a folder renamed inside a renamed one). Followed
 * one move only, a folder deleted elsewhere stayed here under the inner rename.
 */
function movedHere(ctx: SyncContext, cloudPath: string): string {
    let here = cloudPath;
    const used = new Set<string>();
    for (;;) {
        const via = [...ctx.pendingFolderMoves]
            .filter(([to, from]) => !used.has(to) && here.startsWith(from + "/"))
            .sort((x, y) => y[1].length - x[1].length)[0];
        if (!via) return here;
        used.add(via[0]);
        here = via[0] + here.slice(via[1].length);
    }
}

/** Kept for the most recent folders only (a folder back after long is listed by a full scan) */
const DEPARTED_KEPT = 200;

function noteDeparted(s: FolderState, id: string): void {
    s.departed.delete(id);
    s.departed.add(id);
    for (const old of s.departed) {
        if (s.departed.size <= DEPARTED_KEPT) break;
        s.departed.delete(old);
    }
}

/**
 * A folder that left the cloud with folders inside is back: the folders inside it
 * now, listed (Drive reports none of them), arrive with it. A listing that failed
 * leaves the whole tree to be listed by a later sync.
 */
async function arriveInside(ctx: SyncContext, s: FolderState, id: string, path: string): Promise<void> {
    if (!s.departed.delete(id)) return;
    s.changed = true;
    let inside;
    try {
        inside = await ctx.adapter.listFiles(id);
    } catch (e) {
        await ctx.log(`[Folders] Could not list folder ${path} come back to the cloud: ${String(e)}`, "warn");
        s.listingOwed = true;
        return;
    }
    const sub = inside.filter((f) => f.kind === "folder" && f.path).sort((a, b) => a.path.split("/").length - b.path.split("/").length);
    for (const f of sub) await arrive(ctx, s, f.id, `${path}/${f.path}`);
    if (sub.length > 0) await ctx.log(`[Folders] Folder ${path} came back to the cloud with ${sub.length} folder(s) inside`, "debug");
}

/** A known cloud folder (and the known folders inside it) left the cloud */
function leave(ctx: SyncContext, s: FolderState, id: string): void {
    // Pushed out of its place and now gone (deleted in the cloud): its place and the
    // folders that were inside it are taken away here (a folder known there now keeps its place)
    const shifted = s.displaced.get(id);
    if (shifted !== undefined) {
        for (const [inner, innerPath] of [...s.displaced]) {
            if (inner === id || innerPath.startsWith(shifted + "/")) {
                s.displaced.delete(inner);
                s.notMade.delete(inner);
                s.gone.set(innerPath, "");
            }
        }
    }
    const path = s.known.get(id);
    if (path === undefined) return;
    const paths = [...s.known.values()];
    for (const [subId, subPath] of [...s.known]) {
        if (subId === id || subPath.startsWith(path + "/")) {
            if (paths.some((p) => p.startsWith(subPath + "/"))) noteDeparted(s, subId);
            s.known.delete(subId);
            s.notMade.delete(subId);
            s.gone.set(subPath, "");
            // Inside a folder moved here (not pushed yet): here it is at the moved
            // place. Left there, it stayed in the moved folder and was pushed again.
            const here = movedHere(ctx, subPath);
            if (here !== subPath) s.gone.set(here, "");
        }
    }
}

/**
 * Follow the folder changes of one page of the change feed. Folders arriving are
 * made here right away (the notes of the page then move into them); folders
 * leaving are taken away by removeFoldersGoneFromCloud at the end of the pull.
 */
export async function followFolderChanges(
    ctx: SyncContext,
    changes: ReadonlyArray<{ fileId: string; removed?: boolean; file?: { id: string; path: string; kind: string } }>,
): Promise<void> {
    const s = state.get(ctx);
    if (!s) return;
    for (const change of changes) {
        if (change.removed || !change.file) leave(ctx, s, change.fileId);
        else if (change.file.kind === "folder" && change.file.path) {
            await arrive(ctx, s, change.file.id, change.file.path);
            if (s.known.get(change.file.id) === change.file.path) await arriveInside(ctx, s, change.file.id, change.file.path);
        }
    }
    await saveIfChanged(ctx, s);
}

/**
 * Saved right away when folders were made here: an app killed before the next save
 * found folders it did not know, took them for new ones and made them again in the
 * cloud, where another device had moved them meanwhile (a copy at the old place).
 */
async function saveIfChanged(ctx: SyncContext, s: FolderState): Promise<void> {
    if (!s.changed) return;
    s.changed = false;
    await saveLocalIndex(ctx, true);
}

/**
 * The whole folder tree is to be listed (the change feed starts from a new
 * cursor). Saved before the cursor is: listed on a later sync when this one fails
 * or the app is killed first. Without a known tree it is listed anyway.
 */
export async function oweFolderListing(ctx: SyncContext): Promise<void> {
    const s = state.get(ctx);
    if (!s || s.listingOwed || !mirrorsFolders(ctx)) return;
    s.listingOwed = true;
    s.changed = true;
    await saveIfChanged(ctx, s);
}

/**
 * Compare the cloud's whole folder tree with the one known here (first sync of
 * this device, or after the change feed was lost). Without a known tree every
 * cloud folder is new here.
 */
export async function reconcileFolderTree(ctx: SyncContext): Promise<void> {
    if (!mirrorsFolders(ctx)) return;
    if (state.get(ctx) && !state.get(ctx)!.listingOwed) return;
    const listed = await ctx.adapter.listFolders!();
    const s = state.get(ctx) ?? { known: new Map<string, string>(), gone: new Map<string, string>(), moves: new Map<string, string>(), displaced: new Map<string, string>(), notMade: new Set<string>(), departed: new Set<string>() };
    const ids = new Set(listed.map((f) => f.id));
    for (const id of [...s.known.keys()]) if (!ids.has(id)) leave(ctx, s, id);
    for (const id of [...s.displaced.keys()]) if (!ids.has(id)) leave(ctx, s, id);
    for (const id of [...s.notMade]) if (!s.known.has(id)) s.notMade.delete(id);
    // (The whole tree is listed here: no folder to list on its own)
    s.departed.clear();
    // Parents first: a moved parent carries its known subfolders with it
    for (const f of [...listed].sort((a, b) => a.path.split("/").length - b.path.split("/").length)) {
        await arrive(ctx, s, f.id, f.path);
    }
    s.listingOwed = false;
    state.set(ctx, s);
    s.changed = true;
    await saveIfChanged(ctx, s);
    await ctx.log(`[Folders] Cloud folder tree listed: ${s.known.size} folder(s)`, "debug");
}

/**
 * Take away the folders that left the cloud, once the pull took their notes
 * away. A folder still holding a file stays (with the folders on its way to it).
 */
export async function removeFoldersGoneFromCloud(ctx: SyncContext): Promise<void> {
    const s = state.get(ctx);
    if (!s || s.gone.size === 0) return;
    const still = new Set([...s.known.values()].map((p) => keyOf(ctx, p)));
    // Waiting on a change here (a move or a new folder to push): looked at again later
    const waits = (p: string) => ctx.dirtyPaths.has(p) || localChangePending(ctx, p);
    const keep = (p: string) => still.has(keyOf(ctx, p)) || outOfScope(ctx, p) || waits(p);
    const left = new Set([...s.gone.keys()].map((p) => keyOf(ctx, p)));
    // A folder inside that did not leave the cloud with it was made here (while the
    // app was closed: the scan that finds it runs after this pull). Taken with the
    // folder around it, it was lost; kept, the push brings it (and its parents) to the cloud.
    const keepInside = (p: string) => keep(p) || !left.has(keyOf(ctx, p));
    for (const path of [...s.gone.keys()].sort((a, b) => b.length - a.length)) {
        if (waits(path) && !still.has(keyOf(ctx, path))) continue;
        if (keep(path)) {
            s.gone.delete(path);
            continue;
        }
        try {
            if (await removeLocalFolderIfEmpty(ctx, path, keepInside)) {
                await ctx.log(`[Folders] Removed folder that left the cloud: ${path}`, "debug");
            }
            // Still holding a file (a note to push, or one a later pull takes
            // away): looked at again then. Forgotten now, it stayed here for good
            // once the note went (renamed away by another device), or a scan took
            // it for a new folder.
            if (!(await ctx.vault.exists(path))) s.gone.delete(path);
        } catch (e) {
            // Kept, tried again next pull: forgotten, the scan took the folder for a
            // new one and pushed it back (a deleted folder revived, a moved one copied)
            await ctx.log(`[Folders] Could not remove folder ${path}, tried again later: ${String(e)}`, "debug");
        }
    }
}

/** A file (not a folder) at this path or one of its parents */
async function fileInTheWay(ctx: SyncContext, path: string): Promise<boolean> {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
        const st = await ctx.vault.stat(parts.slice(0, i).join("/"));
        if (!st) return false;
        if (st.type !== "folder") return true;
    }
    return false;
}

/**
 * Known cloud folders made here at the end of a pull: the file that had the name
 * was taken away by it (a note replaced by a folder of that name).
 */
export async function makeFoldersNotMade(ctx: SyncContext): Promise<void> {
    const s = state.get(ctx);
    if (!s || s.notMade.size === 0) return;
    await makeFoldersLetIn(ctx, s);
}

/**
 * Known cloud folders not made here (left out when they arrived, or a file had the
 * name) that can be now (settings changed, the file gone): made here, as a pull
 * would have made them. One that
 * cannot be made stays not made, tried again by the next scan.
 */
async function makeFoldersLetIn(ctx: SyncContext, s: FolderState): Promise<void> {
    for (const id of [...s.notMade]) {
        const p = s.known.get(id);
        if (p === undefined) {
            s.notMade.delete(id);
            continue;
        }
        if (outOfScope(ctx, p) || localChangePending(ctx, p) || (await fileInTheWay(ctx, p))) continue;
        try {
            if (await makeLocalFolder(ctx, p)) await ctx.log(`[Folders] Made folder now in the sync: ${p}`, "debug");
            s.notMade.delete(id);
            s.changed = true;
        } catch (e) {
            await ctx.log(`[Folders] Could not make folder ${p}: ${String(e)}`, "debug");
        }
    }
    await saveIfChanged(ctx, s);
}

/** Whether a folder found here is gone from the cloud but not taken away yet */
export function leftTheCloud(ctx: SyncContext, path: string): boolean {
    const s = state.get(ctx);
    return !!s && [...s.gone.keys()].some((g) => keyOf(ctx, g) === keyOf(ctx, path));
}

/**
 * The folders of this vault (in the sync), compared with the known cloud tree:
 * new here (not known, push creates them) and known but no longer here (deleted
 * while the app did not see it, push deletes them).
 */
export async function scanLocalFolders(ctx: SyncContext): Promise<{ added: string[]; missing: string[] }> {
    const s = state.get(ctx);
    if (!s || !mirrorsFolders(ctx)) return { added: [], missing: [] };
    await makeFoldersLetIn(ctx, s);
    const local = new Map<string, string>();
    const walk = async (dir: string) => {
        const { folders } = await ctx.vault.list(dir);
        for (const f of folders) {
            if (outOfScope(ctx, f)) continue;
            local.set(keyOf(ctx, f), f);
            await walk(f);
        }
    };
    await walk("");
    const known = new Set([...s.known.values()].map((p) => keyOf(ctx, p)));
    // Folders pushed out of their place (moved away, not pulled yet) are not new here either
    for (const p of s.displaced.values()) known.add(keyOf(ctx, p));
    const added = [...local.entries()].filter(([k, p]) => !known.has(k) && !leftTheCloud(ctx, p)).map(([, p]) => p);
    const missing = [...s.known]
        .filter(([id, p]) => !s.notMade.has(id) && !outOfScope(ctx, p) && !local.has(keyOf(ctx, p)) && !localChangePending(ctx, p))
        .map(([, p]) => p);
    return { added, missing };
}
