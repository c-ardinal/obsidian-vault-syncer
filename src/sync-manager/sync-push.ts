import { forgetFolderInCloud, knowsCloudFolderAt, knownCloudFoldersUnder, localFoldersUnder, mirrorsFolders, movedFolderId, noteFoldersInCloud } from "./folder-sync";
import { CtxState } from "./context-state";
import { removeRemote, RemovalDeclinedError } from "./remote-deletion";
import { noteUploadedForRetention } from "./revision-retention";
import { recordActivity } from "./device-registry";
import { reviewPlan, type PlanDecision, type PlannedChange } from "./sync-plan";
import { cloudHashMatches, contentFingerprint } from "./content-fingerprint";
import type { CloudFile } from "../types/adapter";
import type { SyncContext } from "./context";
import type { LocalFileIndex } from "./types";
import {
    runParallel,
    compress,
    isManagedSeparately,
    isAlwaysForbiddenOnRemote,
    shouldNotBeOnRemote,
    shouldIgnore,
    isDeviceExcluded,
    deviceMaxFileBytes,
    exceedsDeviceSizeLimit,
    hashContent,
    makeLocalFolder,
    noteVacatedFolder,
} from "./file-utils";
import { loadCommunication, saveIndex, saveLocalIndex, releaseLockAfterPush, findForeignLock, renameLocal, confirmMissingForDeletion, clearDeleteIntent, hasDeleteIntent, noteDeleteIntent, takeUnsyncedRename, peekUnsyncedRename, takeReplacedNote, noteVanishedUpload } from "./state";
import { pullFileSafely } from "./merge";
import { isMergeableText, recoverOverwrittenVersion, watchLateLanding } from "./overwrite-recovery";
import { watchLateDuplicate } from "./merge";
import { findPathCollision, freeCollisionPath, moveIndexEntry, pathKey } from "./path-collision";
import { TransferPriority } from "./transfer-types";
import { formatSize } from "../utils/format";
import { basename, dirname } from "../utils/path";
import { recheckEventsDuringSync, scanObsidianChanges, scanVaultChanges } from "./sync-scan";
import {
    computeLocalHash,
    getThresholdBytes,
    generateTransferId,
    markPendingTransfer,
    buildRemoteIndexPayload,
    checkIndexOverwrite,
    clearIndexUploadOwed,
    markIndexUploadOwed,
    owesIndexUpload,
    takeHandBack,
    recordAttemptedUpload,
    forgetAttemptedUpload,
    isAttemptedUpload,
    moveAttemptedUploads,
    forgetAttemptedVersion,
    attemptedUploadsSnapshot,
    pendingPullsOf,
    takePriorRunAttempts,
    PRIOR_RUN_LANDING_MS,
    noteDeletionMark,
} from "./sync-helpers";
import { storesTransformedContent } from "./content-identity";
import { inConfigDir } from "../utils/config-dir";


/**
 * The cloud folder a folder move here takes along, or null when the notes move one
 * by one instead. The folder the user moved is the one this device knew at the old
 * place at that moment (its id): looked up by the old name, a folder another device
 * made there since (after moving the first one away itself) was taken and moved onto
 * the same name: two folders of one name. Not moved either when the new place holds
 * a cloud folder already (moved there by another device too).
 */
async function folderToMove(ctx: SyncContext, oldPath: string, newPath: string): Promise<CloudFile | null> {
    // A folder there already: another one, or ours moved there by another device too
    const at = await ctx.adapter.getFileMetadata(newPath);
    if (at?.kind === "folder") return null;
    const movedId = movedFolderId(ctx, newPath);
    if (movedId) {
        // A failed lookup throws: the move is tried again next sync. Not found: the
        // folder moved here was deleted in the cloud meanwhile, and a folder at the old
        // path now is another one (made there since): moved here it took that one's
        // notes along. The notes moved here go one by one instead.
        const meta = await ctx.adapter.getFileMetadataById(movedId, oldPath);
        return meta?.kind === "folder" ? meta : null;
    }
    const meta = await ctx.adapter.getFileMetadata(oldPath);
    return meta?.kind === "folder" ? meta : null;
}

/**
 * A folder moved here onto one the cloud has there already (made or moved there by
 * another device): its notes move one by one into that one. The folder they leave
 * goes with the next push, as a folder deleted here (the guard waits for the notes
 * to leave it, and keeps it for what another device put there); the folders inside
 * are made in the joined one first. Left as it was, it
 * stayed in the cloud, empty, and came back on every other device.
 */
async function leaveMergedFolder(ctx: SyncContext, oldPath: string, newPath: string): Promise<void> {
    const id = movedFolderId(ctx, newPath);
    if (!id || !knowsCloudFolderAt(ctx, id, oldPath) || (await ctx.vault.exists(oldPath))) return;
    const at = await ctx.adapter.getFileMetadataById(id, oldPath);
    if (at?.kind !== "folder" || at.path !== oldPath) return;
    // The folders inside (empty ones too: only notes move one by one) are made in
    // the folder joined first. Removed with the old folder without, they were lost
    // on every other device.
    const inside = await localFoldersUnder(ctx, newPath);
    if (inside.length > 0) await noteFoldersInCloud(ctx, await ctx.adapter.ensureFoldersExist(inside));
    ctx.deletedFolders.add(oldPath);
    ctx.dirtyPaths.set(oldPath, Date.now());
    await ctx.log(`[Smart Push] Folder ${oldPath} moved onto ${newPath} already in the cloud: its notes move one by one, the folder goes next sync`, "info");
}

/** Walk directory tree of missing files to infer deleted folders */
async function inferDeletedFolders(ctx: SyncContext): Promise<void> {
    if (ctx.dirtyPaths.size === 0) return;

    const checkedFolders = new Set<string>();
    const missingFiles: string[] = [];

    for (const path of ctx.dirtyPaths.keys()) {
        if (ctx.index[path]) {
            const exists = await ctx.vault.exists(path);
            if (!exists) {
                missingFiles.push(path);
            }
        }
    }

    for (const path of missingFiles) {
        let folder = dirname(path);
        while (folder) {
            if (checkedFolders.has(folder)) break;
            if (shouldIgnore(ctx, folder)) break;
            if (ctx.deletedFolders.has(folder)) {
                checkedFolders.add(folder);
                break;
            }

            const exists = await ctx.vault.exists(folder);

            if (!exists) {
                ctx.deletedFolders.add(folder);
                await ctx.log(`[Smart Push] Inferred deleted folder: ${folder}`, "debug");
                folder = dirname(folder);
            } else {
                break;
            }
        }
    }
}

interface PlannedFolderDeletion {
    path: string;
    /** Synced files inside the folder (removed with it) */
    contains: string[];
}

/** Folders deleted on this device, deepest first, with the synced files inside each */
function planFolderDeletions(ctx: SyncContext): PlannedFolderDeletion[] {
    const folders = Array.from(ctx.deletedFolders).sort((a, b) => b.length - a.length);
    const indexed = Object.keys(ctx.index);
    return folders.map((path) => ({
        path,
        contains: indexed.filter((p) => p.startsWith(path + "/")),
    }));
}

/**
 * Whether everything in the cloud folder is a note deleted here. Drive removes a
 * folder with all it holds, including notes another device put there after this
 * device deleted the folder (they were lost, on every device). Unknown when the
 * folder cannot be listed: then it is not removed now, and checked again by the
 * next push (declined, the deletion of an empty folder was lost for good).
 */
async function removesOnlyDeletedNotes(
    ctx: SyncContext,
    folderPath: string,
    folderId: string,
    /** Gets the ids of what the cloud folder holds, as listed */
    listed?: (ids: Set<string>) => void,
): Promise<boolean | "unknown" | "later"> {
    let inside: CloudFile[];
    try {
        inside = await ctx.adapter.listFiles(folderId);
    } catch (e) {
        await ctx.log(`[Smart Push] Could not list folder ${folderPath}: ${String(e)}`, "warn");
        return "unknown";
    }
    listed?.(new Set(inside.map((f) => f.id)));
    const prefix = folderPath + "/";
    const deletedHere = new Set<string>();
    /** Notes moved out of the folder here, their moves not pushed yet (they leave it in this push) */
    const movedOut = new Set<string>();
    for (const [p, e] of Object.entries(ctx.index)) {
        if (!e.fileId) continue;
        if (p.startsWith(prefix)) {
            // Left out here (images and media turned off since, a pattern): missing
            // here, it is not deleted here. Taken for deleted, the folder went with
            // it from every device.
            if (shouldIgnore(ctx, p)) continue;
            if (!(await ctx.vault.exists(p))) deletedHere.add(e.fileId);
        } else if (ctx.dirtyPaths.has(p)) movedOut.add(e.fileId);
    }
    // A folder inside that this device does not know there was made or moved in by
    // another device after this device's pull: removed with it, it was lost on every
    // device. Kept, the next pull brings it here (the folder exists again then).
    const foreignFolder = inside.some(
        (f) => f.kind === "folder" && knowsCloudFolderAt(ctx, f.id, `${folderPath}/${f.path}`) === false,
    );
    if (foreignFolder) return false;
    // A folder inside still to be moved out (its move failed, tried again next sync):
    // removed with it now, it was lost with the folders inside it. Like a note moved
    // out, the folder goes with the next push, once that one left it.
    const movingOut = new Set<string>();
    for (const [to, from] of ctx.pendingFolderMoves) {
        if (to.startsWith(prefix)) continue;
        const id = movedFolderId(ctx, to);
        if (id) movingOut.add(id);
        else if (from.startsWith(prefix)) movingOut.add(`path:${from.slice(prefix.length)}`);
    }
    if (inside.some((f) => f.kind === "folder" && (movingOut.has(f.id) || movingOut.has(`path:${f.path}`)))) return "later";
    const files = inside.filter((f) => f.kind !== "folder" && !deletedHere.has(f.id));
    if (files.length === 0) return true;
    // Only notes still to be moved out: removed with the folder now, they were lost.
    // The folder goes with the next push, once they left it.
    return files.every((f) => movedOut.has(f.id)) ? "later" : false;
}

/** Delete folders from remote (deepest first). Folders the guard held are left for a later sync. */
async function executeFolderDeletions(
    ctx: SyncContext,
    planned: PlannedFolderDeletion[],
    decision: PlanDecision,
): Promise<{ folderDeletedCount: number; declined: string[] }> {
    let folderDeletedCount = 0;
    /** Folders not removed as a whole: their deleted notes go one by one in this push */
    const declined: string[] = [];

    // Only what was planned and reviewed (a folder deleted while this push ran waits for the next one)
    const folders = planned
        .map((f) => f.path)
        .filter((p) => ctx.deletedFolders.has(p) && decision.allows("delete-remote", p));
    if (folders.length === 0) return { folderDeletedCount, declined };

    ctx.startActivity();
    await ctx.log(
        `[Smart Push] Processing ${folders.length} deleted folder(s)...`,
        "debug",
    );

    // planned is sorted by depth (deepest first) to handle nested deletions cleanly
    for (const folderPath of folders) {
        /** Files under the folder here that the cloud holds elsewhere: not gone with it */
        const elsewhere = new Set<string>();
        try {
            const found = await ctx.adapter.getFileMetadata(folderPath);
            // Another folder there now (moved or made there by another device since
            // this device saw the deleted one): not the folder deleted here
            const foreign = found?.kind === "folder" && knowsCloudFolderAt(ctx, found.id, folderPath) === false;
            if (foreign) await ctx.log(`[Smart Push] Folder ${folderPath} in the cloud is not the one deleted here: kept`, "info");
            const meta = foreign ? null : found;
            if (meta && meta.id) {
                const decline = async () => {
                    // The folder holds notes this device did not delete (another device
                    // added them, or a pull brought them here since): removing it would
                    // take them too. Its deleted notes go one by one (still marked).
                    ctx.deletedFolders.delete(folderPath);
                    declined.push(folderPath);
                    await ctx.log(
                        `[Smart Push] Folder ${folderPath} holds notes not deleted here: deleting its notes one by one`,
                        "info",
                    );
                    // The cloud keeps the folder: here again too. Left away, it was
                    // missing here for good once the notes kept in it were deleted
                    // before this device pulled them (and every scan listed it again).
                    if (mirrorsFolders(ctx) && (await makeLocalFolder(ctx, folderPath))) {
                        await ctx.log(`[Smart Push] Folder ${folderPath} made here again (kept in the cloud)`, "debug");
                    }
                };
                /** What the cloud folder held when last listed */
                let inside = new Set<string>();
                const listed = (ids: Set<string>) => (inside = ids);
                const removable = meta.kind === "folder" ? await removesOnlyDeletedNotes(ctx, folderPath, meta.id, listed) : true;
                if (removable === "unknown") continue;
                if (removable === "later") {
                    await ctx.log(`[Smart Push] Folder ${folderPath} still holds notes moved out of it here: deleted next sync`, "debug");
                    continue;
                }
                if (!removable) {
                    await decline();
                    continue;
                }
                if (meta.kind === "folder") {
                    try {
                        await removeRemote(
                            ctx,
                            {
                                id: meta.id,
                                path: folderPath,
                                kind: "folder",
                                // Checked again right before the removal: a note another
                                // device uploaded into it meanwhile (while the copies to
                                // the trash were made) went with the folder, on every device
                                // (checked again by the next push, which declines it then)
                                stillRemovable: async () => (await removesOnlyDeletedNotes(ctx, folderPath, meta.id, listed)) === true,
                            },
                            "user-folder",
                        );
                    } catch (e) {
                        if (!(e instanceof RemovalDeclinedError)) throw e;
                        await ctx.log(`[Smart Push] Folder ${folderPath} changed while being deleted: checked again next sync`, "info");
                        continue;
                    }
                    // The files inside went with it, each as last seen here. A file moved
                    // in here and not pushed was elsewhere in the cloud: it stays marked
                    // and goes one by one (taken for gone, its deletion was lost)
                    for (const [p, e] of Object.entries(ctx.index)) {
                        if (!p.startsWith(folderPath + "/") || !e.fileId) continue;
                        if (inside.has(e.fileId)) noteDeletionMark(ctx, e.fileId, e.hash, { path: p, plain: e.plainHash ?? e.hash });
                        else elsewhere.add(p);
                    }
                    forgetFolderInCloud(ctx, meta.id);
                    recordActivity(ctx, "delete", folderPath);
                    ctx.logger.markActionTaken();
                    folderDeletedCount++;
                    await ctx.log(`[Smart Push] Deleted remote folder: ${folderPath}`, "info");
                    await ctx.notify("noticeFileTrashed", basename(folderPath));
                }
            } else {
                await ctx.log(
                    `[Smart Push] Folder not found on remote (already deleted?): ${folderPath}`,
                    "warn",
                );
                // Its files may still be in the cloud (found by id, not by folder path):
                // forgetting them here left them there for good while this device no
                // longer had them. Leave them to be deleted one by one (as for a folder
                // whose removal failed); the folder is settled once none is left.
                const children = Object.keys(ctx.index).filter(
                    (p) => p.startsWith(folderPath + "/") && ctx.index[p].fileId,
                );
                let stillInCloud = false;
                for (const p of children) {
                    if (await ctx.adapter.getFileMetadataById(ctx.index[p].fileId)) {
                        stillInCloud = true;
                        break;
                    }
                }
                if (stillInCloud) continue;
            }

            const prefix = folderPath + "/";
            // The folder may have been made again since (a note moved into a new folder
            // of that name): what is in it now is not part of the deletion. Clearing it
            // too left a new note there unsynced for good.
            for (const dirtyPath of Array.from(ctx.dirtyPaths.keys())) {
                if (dirtyPath.startsWith(prefix) && !elsewhere.has(dirtyPath) && !(await ctx.vault.exists(dirtyPath))) {
                    ctx.dirtyPaths.delete(dirtyPath);
                }
            }
            const allPaths = Object.keys(ctx.index);
            for (const path of allPaths) {
                if (path.startsWith(prefix) && !elsewhere.has(path) && !(await ctx.vault.exists(path))) {
                    delete ctx.index[path];
                    delete ctx.localIndex[path];
                }
            }
            ctx.deletedFolders.delete(folderPath);
        } catch (e) {
            await ctx.log(`[Smart Push] Failed to delete folder ${folderPath}: ${String(e)}`, "error");
        }
    }

    return { folderDeletedCount, declined };
}

/**
 * The user may rename (or delete) a NEW file while its first upload is in flight.
 * The rename event finds no index entry for the old path yet, so it is treated as
 * a brand-new file, and the finished upload would then register the old path too:
 * both names end up on every device. If the uploaded path vanished locally, adopt
 * the upload under its new name as a pending move (or mark it for remote deletion).
 * Returns true when the upload was re-homed this way.
 */
export async function reconcileVanishedAfterUpload(
    ctx: SyncContext,
    path: string,
    content: ArrayBuffer,
    entry: LocalFileIndex[string],
): Promise<boolean> {
    if (await ctx.vault.exists(path)) {
        // On Windows/macOS a letter-case-only rename ("Todo.md" -> "todo.md") leaves the
        // old spelling "existing": without this the upload stayed under the old name
        // while the note was renamed here.
        const to = peekUnsyncedRename(ctx, path);
        if (!(ctx.caseInsensitiveFs && to && to !== path && pathKey(to) === pathKey(path))) return false;
    }
    // An already-synced file renamed during the upload: the rename handler moved its
    // index entry (same fileId) to the new path, with a pendingMove from `path`. Record
    // that the remote now holds what we uploaded; registering `path` for deletion here
    // made the next push move the file AND delete it by the same fileId (data loss).
    for (const [p, e] of Object.entries(ctx.index)) {
        if (p === path || !entry.fileId || e.fileId !== entry.fileId) continue;
        const updated = { ...e, hash: entry.hash, plainHash: entry.plainHash, size: entry.size };
        ctx.index[p] = updated;
        if (ctx.localIndex[p]) {
            ctx.localIndex[p] = {
                ...ctx.localIndex[p],
                hash: entry.hash,
                plainHash: entry.plainHash,
                size: entry.size,
                lastAction: "push",
            };
        }
        ctx.dirtyPaths.delete(path);
        // The rename moved our upload record with the entry: the upload is settled now,
        // and a stale record later made this version look like an unconfirmed upload
        // (a wrong merge base, so a false conflict)
        forgetAttemptedVersion(ctx, p, contentFingerprint(content));
        await ctx.log(`[Smart Push] ${path} was renamed to ${p} during upload.`, "info");
        return true;
    }
    // Renamed again (or deleted) before that event arrived: the recorded name is gone
    // too. Deleting the upload now and creating the note anew under its final name made
    // two copies once another device edited the upload meanwhile. Keep it as our
    // attempted upload: the next push (or a pull of it) moves it to the final name.
    const pendingTo = peekUnsyncedRename(ctx, path);
    if (pendingTo && !ctx.index[pendingTo] && !(await ctx.vault.exists(pendingTo))) {
        recordAttemptedUpload(ctx, path, contentFingerprint(content));
        ctx.dirtyPaths.delete(path);
        await ctx.log(
            `[Smart Push] ${path} was renamed again during upload. Settling the upload next sync.`,
            "info",
        );
        return true;
    }
    // Renamed (and maybe edited since): the rename handler recorded where it went.
    const renamedTo = takeUnsyncedRename(ctx, path);
    if (renamedTo && !ctx.index[renamedTo] && (await ctx.vault.exists(renamedTo))) {
        const moved = { ...entry, forcePush: true, pendingMove: { oldPath: path } };
        ctx.index[renamedTo] = moved;
        ctx.localIndex[renamedTo] = { ...moved };
        ctx.dirtyPaths.delete(path);
        ctx.dirtyPaths.set(renamedTo, Date.now());
        forgetAttemptedVersion(ctx, renamedTo, contentFingerprint(content));
        await ctx.log(
            `[Smart Push] ${path} was renamed to ${renamedTo} during upload. Will move the remote file.`,
            "info",
        );
        return true;
    }
    const uploadedHash = contentFingerprint(content);
    for (const candidate of ctx.dirtyPaths.keys()) {
        if (candidate === path || ctx.index[candidate]) continue;
        try {
            if (!(await ctx.vault.exists(candidate))) continue;
            const stat = await ctx.vault.stat(candidate);
            if (stat?.type === "folder" || stat?.size !== content.byteLength) continue;
            if (contentFingerprint(await ctx.vault.readBinary(candidate)) !== uploadedHash) continue;
        } catch {
            continue;
        }
        const moved = { ...entry, forcePush: true, pendingMove: { oldPath: path } };
        ctx.index[candidate] = moved;
        ctx.localIndex[candidate] = { ...moved };
        ctx.dirtyPaths.delete(path);
        forgetAttemptedVersion(ctx, candidate, uploadedHash);
        await ctx.log(
            `[Smart Push] ${path} was renamed to ${candidate} during upload. Will move the remote file.`,
            "info",
        );
        return true;
    }
    // Deleted (or renamed + edited) during upload: register it so the next push deletes it remotely.
    ctx.index[path] = entry;
    ctx.localIndex[path] = { ...entry };
    ctx.dirtyPaths.set(path, Date.now());
    if (entry.fileId) noteVanishedUpload(ctx, path, entry.fileId);
    // Not marked as a deletion: the vault event of a rename made during the upload may
    // still be on its way. Deleting at once (before the event) and creating the note
    // anew under its new name left two copies once another device had edited it. The
    // usual wait for a late rename event applies; a delete event marks it right away.
    await ctx.log(`[Smart Push] ${path} disappeared during upload. Will remove it remotely.`, "info");
    return true;
}

/**
 * What a merge result we upload was made from: our version, and the cloud version it
 * was merged with. The latter is the link to what that version took in itself: known
 * only later (its device's index upload can come after our merge), it was missed, and
 * a device repairing a version replaced earlier saved a conflict copy of lines since
 * edited by its author.
 */
function mergeOrigins(ours: string, remote: string | undefined): string[] {
    return [...new Set([ours, remote].filter((h): h is string => !!h).map((h) => h.toLowerCase()))];
}

/** Upload compressed index + raw backup */
async function uploadRemoteIndex(ctx: SyncContext, againIfReplaced = true): Promise<void> {
    await saveIndex(ctx);
    try {
        // Merge with entries other devices wrote since our last pull (no last-writer-wins loss)
        const indexContent = await buildRemoteIndexPayload(ctx);
        const compressedIndex = await compress(indexContent);
        const uploadedIndex = await ctx.adapter.uploadFile(
            ctx.pluginDataPath,
            compressedIndex,
            Date.now(),
        );
        ctx.index[ctx.pluginDataPath] = {
            fileId: uploadedIndex.id,
            mtime: Date.now(),
            size: uploadedIndex.size,
            hash: uploadedIndex.hash,
        };

        // Upload raw index backup (best effort, uncompressed)
        const rawPath = ctx.pluginDataPath.replace(".json", "_raw.json");
        const uploadRaw = async () => {
            try {
                if (await ctx.vault.exists(rawPath)) {
                    await ctx.adapter.uploadFile(rawPath, indexContent, Date.now());
                    await ctx.log(`[Smart Push] Raw index backup uploaded.`, "debug");
                }
            } catch (rawErr) {
                await ctx.log(`[Smart Push] Failed to upload raw index: ${String(rawErr)}`, "debug");
            }
        };

        clearIndexUploadOwed(ctx);
        // The backup and the check are independent of each other: side by side
        const [, replacedOther] = await Promise.all([uploadRaw(), checkIndexOverwrite(ctx, uploadedIndex)]);
        await saveIndex(ctx);
        await ctx.log(`[Smart Push] Index uploaded. Hash: ${uploadedIndex.hash}`, "info");
        // Ours replaced another device's index: the merge records it carried (which
        // versions a merge or repair took in) are learned now, and were missing from the
        // shared index until our next sync. A device repairing a replaced version
        // meanwhile did not see it merged in, and saved a conflict copy. Once only.
        if (replacedOther && againIfReplaced) {
            await uploadRemoteIndex(ctx, false);
            // Their file changes are not pulled here yet: upload again after the next pull
            markIndexUploadOwed(ctx);
            await saveIndex(ctx);
        }
    } catch (e) {
        markIndexUploadOwed(ctx);
        await saveIndex(ctx).catch(() => {});
        await ctx.log(`[Smart Push] Failed to upload index (retried next sync): ${String(e)}`, "error");
    }
}

/** Nothing to push, but an earlier index upload failed: upload it now. */
async function settleOwedIndexUpload(ctx: SyncContext): Promise<void> {
    if (!owesIndexUpload(ctx)) return;
    await ctx.log("[Smart Push] Uploading the index left over from an earlier failed upload.", "info");
    await uploadRemoteIndex(ctx);
}


/**
 * An upload of a NEW note whose response was lost, and the note was renamed or deleted
 * here before the upload was confirmed. The cloud copy under the old name is in no
 * index, and the Changes feed may already be past it (the app was restarted, or the
 * feed was read before the upload landed): no device ever pulled or removed it, and it
 * stayed in the cloud as a stray copy. Move it to the note's new name, or remove it.
 */
async function settleOrphanedUploads(ctx: SyncContext): Promise<void> {
    const attempts = attemptedUploadsSnapshot(ctx);
    if (!attempts) return;
    const queued = new Set((ctx.backgroundTransferQueue.getPendingTransfers?.() ?? []).map((t) => t.path));
    for (const path of Object.keys(attempts)) {
        if (ctx.index[path] || ctx.localIndex[path] || queued.has(path)) continue;
        if (await ctx.vault.exists(path)) continue;
        try {
            const meta = await ctx.adapter.getFileMetadata(path);
            if (!meta?.id || meta.kind === "folder") {
                if (!meta) forgetAttemptedUpload(ctx, path); // never reached the cloud
                continue;
            }
            // A synced file renamed here (pending move): the attempt was an edit of it,
            // not an orphan. Removing it deleted the note in the cloud for every device.
            const owner = Object.entries(ctx.index).find(([, e]) => e.fileId === meta.id)?.[0];
            if (owner) {
                moveAttemptedUploads(ctx, path, owner);
                continue;
            }
            let sent = meta.hash;
            let plainHash: string | undefined;
            if (storesTransformedContent(ctx)) {
                const content = await ctx.adapter.downloadFile(meta.id);
                sent = contentFingerprint(content); // recorded as the exact bytes sent
                plainHash = await hashContent(content);
            }
            if (!sent || !isAttemptedUpload(ctx, path, sent)) continue;
            const now = takeUnsyncedRename(ctx, path);
            if (now && !ctx.index[now] && (await ctx.vault.exists(now))) {
                await ctx.adapter.moveFile(meta.id, basename(now), dirname(now) || null);
                const hash = (meta.hash ?? "").toLowerCase();
                const entry = {
                    fileId: meta.id,
                    mtime: meta.mtime ?? Date.now(),
                    size: meta.size,
                    hash,
                    ...(plainHash ? { plainHash } : {}),
                    lastAction: "push" as const,
                    ancestorHash: hash,
                };
                ctx.index[now] = { ...entry };
                ctx.localIndex[now] = { ...entry };
                ctx.dirtyPaths.set(now, ctx.dirtyPaths.get(now) ?? Date.now());
                // Persist both indexes now: killed before the next save, the note
                // looked unsynced after the restart and its next rename left the moved
                // cloud file behind as a duplicate.
                await saveIndex(ctx);
                await ctx.log(`[Smart Push] Moved our earlier upload of ${path} to ${now}.`, "info");
            } else {
                await removeRemote(ctx, { id: meta.id, path, kind: "file" }, "superseded-upload");
                await ctx.log(`[Smart Push] Removed our earlier upload of ${path} (no longer here under that name).`, "info");
            }
            forgetAttemptedUpload(ctx, path);
            await saveLocalIndex(ctx, true);
        } catch (e) {
            await ctx.log(`[Smart Push] Could not settle earlier upload of ${path}: ${String(e)}`, "warn");
        }
    }
}

/**
 * Smart Push - upload only dirty files
 * O(1) when no dirty files, O(dirty count + .obsidian scan) otherwise
 * If scanVault is true, performs O(N) full vault scan before pushing
 */
/**
 * Counts full-cleanup requests (triggerFullCleanup). A request made while a push
 * runs (a setting changed mid-sync) came after that push's scan: the push must
 * leave the flag set, or the scan it asked for never happened.
 */
const cleanupRequests = new CtxState<number>("fullCleanupRequests", "Full-cleanup requests so far (a push resets the flag only for those it saw)");

export function noteFullCleanupRequest(ctx: object): void {
    cleanupRequests.set(ctx, (cleanupRequests.get(ctx) ?? 0) + 1);
}

export async function smartPush(ctx: SyncContext, scanVault: boolean): Promise<boolean> {
    const cleanupSeen = cleanupRequests.get(ctx) ?? 0;
    if (scanVault) {
        ctx.progress?.setPhase("scanning");
        await scanVaultChanges(ctx);
    }

    await recheckEventsDuringSync(ctx);
    await settleOrphanedUploads(ctx);

    // Scan .obsidian files for changes (vault events don't fire for these)
    await scanObsidianChanges(ctx);

    if (ctx.forceCleanupNextSync) {
        for (const path of Object.keys(ctx.index)) {
            if (path === ctx.pluginDataPath) continue;
            if (isManagedSeparately(path)) continue;
            if (shouldNotBeOnRemote(ctx, path)) {
                ctx.dirtyPaths.set(path, Date.now());
            }
        }
    }

    await inferDeletedFolders(ctx);
    // A folder deleted here that exists again (a pull brought notes into it, or the
    // user made it again): not a folder deletion any more. Its deleted notes are
    // still marked and go one by one.
    for (const folder of Array.from(ctx.deletedFolders)) {
        if (await ctx.vault.exists(folder)) {
            ctx.deletedFolders.delete(folder);
            await ctx.log(`[Smart Push] Folder ${folder} exists again: deleting its notes one by one`, "debug");
            // The cloud folders that were inside and are not here again went with it
            for (const sub of knownCloudFoldersUnder(ctx, folder)) {
                if (await ctx.vault.exists(sub)) continue;
                if (!(await ctx.vault.exists(dirname(sub)))) continue;
                ctx.deletedFolders.add(sub);
            }
        }
    }

    // Folder deletions are planned here but run only after the whole push was
    // planned and reviewed. Their contents are left out of the per-file loop:
    // the one folder removal removes them (as before, when it ran first).
    const plannedFolders = planFolderDeletions(ctx);
    const underPlannedFolder = (path: string) =>
        plannedFolders.some((f) => path.startsWith(f.path + "/"));
    let folderDeletedCount = 0;
    let moveCount = 0;

    if (ctx.dirtyPaths.size === 0 && plannedFolders.length === 0) {
        await ctx.log("[Smart Push] No dirty files to push. Skipping.", "debug");
        await settleOwedIndexUpload(ctx);
        return false;
    }

    await ctx.log(`[Smart Push] Pushing ${ctx.dirtyPaths.size} dirty files...`, "info");

    const commData = await loadCommunication(ctx);
    const now = Date.now();

    const uploadQueue: Array<{
        path: string;
        mtime: number;
        size: number;
        content: ArrayBuffer;
        dirtyAt: number | undefined;
        /** Result of the by-path lookup done during the hash check (undefined = not looked up) */
        remoteLookup?: CloudFile | null;
        /** md5 of `content`, already computed during the hash check */
        hash: string;
    }> = [];
    const deleteQueue: string[] = [];

    await collapseCollidingNewPaths(ctx);

    const dirtyPathTasks: (() => Promise<void>)[] = [];
    const dirtyPathsSnapshot = Array.from(ctx.dirtyPaths.keys());

    const processDirtyPath = async (path: string): Promise<void> => {
        {
            const mergeLock = findForeignLock(ctx, commData, path, undefined, now);
            if (mergeLock) {
                await ctx.log(
                    `[Smart Push] Skipping: ${path} is being merged by ${mergeLock.holder} (expires in ${Math.round((mergeLock.expiresAt - now) / 1000)}s)`,
                    "debug",
                );
                return;
            }

            // Priority 1: 完全に外部(専用ロジック)で管理するファイル。汎用ループでは一切触らない。
            if (isManagedSeparately(path)) {
                return;
            }

            // Left out on this device: never uploaded or deleted from here
            if (isDeviceExcluded(ctx, path)) {
                ctx.dirtyPaths.delete(path);
                return;
            }
            // Over this device's size limit: left out here, the cloud copy is not touched.
            // Marked again when the file changes, so a file made smaller is uploaded then.
            if (deviceMaxFileBytes(ctx.settings) !== null) {
                const stat = await ctx.vault.stat(path);
                if (stat?.type === "file" && exceedsDeviceSizeLimit(ctx, stat.size)) {
                    ctx.dirtyPaths.delete(path);
                    await ctx.log(`[Smart Push] Left out (over this device's size limit): ${path}`, "debug");
                    return;
                }
            }

            // A new note whose name differs from a synced one only by case/normalization
            // would be the same file on Windows/macOS: rename it before it reaches the cloud.
            if (!ctx.index[path] && (await ctx.vault.exists(path))) {
                const clash = findPathCollision(ctx, path);
                if (clash && (await ctx.vault.exists(clash))) {
                    const mine = await ctx.vault.readBinary(path);
                    const theirs = await ctx.vault.readBinary(clash);
                    if (contentFingerprint(mine) === contentFingerprint(theirs)) {
                        // Same physical file seen under another spelling (case-insensitive
                        // FS): sync it under its known name.
                        ctx.dirtyPaths.delete(path);
                        ctx.dirtyPaths.set(clash, Date.now());
                        return;
                    }
                }
                if (clash) {
                    const newPath = await freeCollisionPath(ctx, path);
                    await renameLocal(ctx, path, newPath);
                    ctx.dirtyPaths.delete(path);
                    ctx.dirtyPaths.set(newPath, Date.now());
                    await ctx.log(
                        `[Smart Push] ${path} has the same name as ${clash} on Windows/macOS. Renamed it to ${newPath}.`,
                        "warn",
                    );
                    return;
                }
            }

            // Priority 2: リモートに存在してはいけないファイル。
            if (shouldNotBeOnRemote(ctx, path)) {
                if (ctx.localIndex[path]) {
                    deleteQueue.push(path);
                }
                return;
            }

            // Deleted here, and on Windows/macOS another synced note now sits under the
            // same name in another spelling: the file "found" is that note. Uploading it
            // to this note's cloud file wrote the other note's text into it.
            const shadowed =
                !!ctx.caseInsensitiveFs &&
                hasDeleteIntent(ctx, path) &&
                !!findPathCollision(ctx, path, ctx.index[path]?.fileId);
            const exists = !shadowed && (await ctx.vault.exists(path));
            if (exists) {
                const stat = await ctx.vault.stat(path);
                if (stat) {
                    if (stat.type === "folder") {
                        // A synced note had this name (deleted, then a folder made under
                        // it): the note goes from the cloud too. Taken for the folder only,
                        // the note stayed in the cloud beside it for good.
                        if (ctx.index[path]?.fileId && !deleteQueue.includes(path)) deleteQueue.push(path);
                        const oldPath = ctx.pendingFolderMoves.get(path);
                        if (oldPath) {
                            try {
                                const oldMeta = await folderToMove(ctx, oldPath, path);
                                if (oldMeta?.id) {
                                    const newName = basename(path);
                                    const newParentPath = dirname(path);

                                    await ctx.adapter.moveFile(oldMeta.id, newName, newParentPath);
                                    ctx.pendingFolderMoves.delete(path);
                                    // Folders inside that another device made meanwhile came along
                                    await noteFoldersInCloud(ctx, { [path]: oldMeta.id });
                                    ctx.logger.markActionTaken();
                                    recordActivity(ctx, "rename", path, oldPath);
                                    moveCount++;
                                    ctx.startActivity();
                                    await ctx.log(
                                        `[Smart Push] Moved folder: ${oldPath} -> ${path}`,
                                        "info",
                                    );
                                    await ctx.notify(
                                        "noticeFileMoved",
                                        `${basename(oldPath)} → ${newName}`,
                                    );

                                    // Cleanup pending moves for children
                                    const oldPrefix = oldPath + "/";
                                    for (const p of Object.keys(ctx.index)) {
                                        if (p.startsWith(path + "/")) {
                                            const entry = ctx.index[p];
                                            const from = entry.pendingMove?.oldPath;
                                            if (from?.startsWith(oldPrefix) && path + "/" + from.slice(oldPrefix.length) !== p) {
                                                // Renamed inside the folder too: still to do, from
                                                // its place in the cloud folder just moved
                                                const carried = { oldPath: path + "/" + from.slice(oldPrefix.length) };
                                                entry.pendingMove = carried;
                                                if (ctx.localIndex[p]) ctx.localIndex[p].pendingMove = { ...carried };
                                            } else if (from?.startsWith(oldPrefix)) {
                                                // Written by a pull at the old place after the
                                                // folder moved here (the rename event came later):
                                                // it moved with the cloud folder. Left there, it
                                                // was uploaded again as a new note (a duplicate).
                                                if (!(await ctx.vault.exists(p)) && (await ctx.vault.exists(from))) {
                                                    await renameLocal(ctx, from, p);
                                                    ctx.dirtyPaths.delete(from);
                                                    noteVacatedFolder(ctx, from);
                                                    await ctx.log(`[Smart Push] Moved with its folder: ${from} -> ${p}`, "debug");
                                                }
                                                delete entry.pendingMove;
                                                delete entry.forcePush;
                                                if (ctx.localIndex[p]) {
                                                    delete ctx.localIndex[p].pendingMove;
                                                    delete ctx.localIndex[p].forcePush;
                                                }
                                            }
                                        }
                                    }

                                    // Notes a pull put under the old name after the rename here
                                    // were in the cloud folder just moved: they moved with it
                                    for (const p of Object.keys(ctx.index)) {
                                        if (!p.startsWith(oldPrefix)) continue;
                                        const to = path + p.slice(oldPath.length);
                                        if (ctx.index[to] || !(await ctx.vault.exists(p)) || (await ctx.vault.exists(to))) {
                                            continue;
                                        }
                                        await renameLocal(ctx, p, to);
                                        ctx.index[to] = ctx.index[p];
                                        delete ctx.index[p];
                                        if (ctx.localIndex[p]) {
                                            ctx.localIndex[to] = ctx.localIndex[p];
                                            delete ctx.localIndex[p];
                                        }
                                        const dirtyAt = ctx.dirtyPaths.get(p);
                                        if (dirtyAt !== undefined) {
                                            ctx.dirtyPaths.delete(p);
                                            ctx.dirtyPaths.set(to, dirtyAt);
                                        }
                                        noteVacatedFolder(ctx, p);
                                        await ctx.log(`[Smart Push] Moved with its folder: ${p} -> ${to}`, "debug");
                                    }

                                    ctx.pendingFolderMoves.delete(path);
                                    ctx.dirtyPaths.delete(path);
                                    return;
                                }
                                await leaveMergedFolder(ctx, oldPath, path);
                            } catch (e) {
                                // Tried again next sync, with the notes inside: made new here
                                // instead, the folder stayed at its old place in the cloud (a
                                // copy), and the notes moved one by one made that new folder
                                await ctx.log(
                                    `[Smart Push] Folder move failed for ${path}, tried again next sync: ${String(e)}`,
                                    "warn",
                                );
                                heldFolderMoves.push(path);
                                return;
                            }
                        }

                        // Holds files synced from the cloud (e.g. the folder was just created
                        // here by a pull): it is there already, no request needed
                        const inCloud = Object.entries(ctx.index).some(
                            ([p, e]) => p.startsWith(path + "/") && !!e.fileId && !e.pendingMove && e.lastAction === "pull",
                        );
                        if (inCloud) {
                            ctx.dirtyPaths.delete(path);
                            ctx.pendingFolderMoves.delete(path);
                            return;
                        }
                        try {
                            // Made anew from a move (nothing in the cloud to move): the
                            // folders inside too. Their own marks went with the old place
                            // (a push between the move and its event dropped them), and
                            // only a full scan found them later.
                            // (One moved in here and not pushed yet is moved by its own move.)
                            const ownMove = (f: string) => [...ctx.pendingFolderMoves.keys()].some((t) => t !== path && (f === t || f.startsWith(t + "/")));
                            const made = oldPath ? [path, ...(await localFoldersUnder(ctx, path)).filter((f) => !ownMove(f))] : [path];
                            let ids;
                            try {
                                ids = await ctx.adapter.ensureFoldersExist(made);
                            } catch (first) {
                                // Asked once more right away (it finds what is there): the
                                // response may be lost with the folder made. Unknown here, the
                                // folder renamed again before the retry stayed in the cloud
                                // at this name (empty, on every other device).
                                await ctx.log(`[Smart Push] Folder ${path} not confirmed, asked again: ${String(first)}`, "debug");
                                ids = await ctx.adapter.ensureFoldersExist(made);
                            }
                            await noteFoldersInCloud(ctx, ids);
                            ctx.logger.markActionTaken();
                            await ctx.log(`[Smart Push] Synced folder: ${path}`, "info");
                            ctx.dirtyPaths.delete(path);
                            ctx.pendingFolderMoves.delete(path);
                            return;
                        } catch (e) {
                            await ctx.log(
                                `[Smart Push] Failed to sync folder ${path}: ${String(e)}`,
                                "error",
                            );
                            return;
                        }
                    }

                    const indexEntry = ctx.index[path];
                    if (indexEntry?.pendingMove && indexEntry.fileId) {
                        const moveInfo = indexEntry.pendingMove;
                        if (takeReplacedNote(ctx, path, moveInfo.oldPath)) {
                            const old = await ctx.adapter
                                .getFileMetadataById(indexEntry.fileId, moveInfo.oldPath)
                                .catch(() => undefined);
                            const knownHash = indexEntry.hash?.toLowerCase();
                            const theirHash = old?.hash?.toLowerCase();
                            if (
                                old &&
                                knownHash &&
                                theirHash &&
                                theirHash !== knownHash &&
                                !isAttemptedUpload(ctx, moveInfo.oldPath, theirHash) &&
                                !isAttemptedUpload(ctx, path, theirHash)
                            ) {
                                // The deleted note was edited on another device: their edit
                                // wins over our delete, and this new note is not that note.
                                // Give it a name of its own and pull theirs back.
                                const alt = await freeCollisionPath(ctx, path);
                                await renameLocal(ctx, path, alt);
                                ctx.logger.markActionTaken();
                                delete ctx.index[path];
                                delete ctx.localIndex[path];
                                ctx.dirtyPaths.delete(path);
                                ctx.dirtyPaths.set(alt, Date.now());
                                moveAttemptedUploads(ctx, path, alt);
                                pendingPullsOf(ctx).set(old.id, {
                                    file: { ...old, path: old.path || moveInfo.oldPath },
                                    attempts: 0,
                                });
                                await saveLocalIndex(ctx);
                                await ctx.log(
                                    `[Smart Push] ${moveInfo.oldPath} was deleted here but edited on another device, and ${path} is a new note. Kept their version and moved the new note to ${alt}.`,
                                    "warn",
                                );
                                return;
                            }
                        }
                        try {
                            const newName = basename(path);
                            const newParentPath = dirname(path);

                            const moved = await ctx.adapter.moveFile(
                                indexEntry.fileId,
                                newName,
                                newParentPath,
                            );
                            ctx.logger.markActionTaken();

                            if (!ctx.index[path]) {
                                // Renamed again (or deleted) while the move was in flight. The
                                // rename handler already moved the entry on, with pendingMove
                                // pointing at this path - which is exactly where the remote file
                                // is now. Re-creating an entry here would leave a ghost with the
                                // same fileId, which a later pull resurrects as a duplicate note.
                                moveCount++;
                                await ctx.log(
                                    `[Smart Push] Moved ${moveInfo.oldPath} -> ${path}, which was renamed again meanwhile.`,
                                    "debug",
                                );
                                return;
                            }

                            // Another device may have updated the file since we last synced
                            // it. Adopting moved.hash here would make our (older) local copy
                            // look like it is based on that newer version, and the following
                            // upload would silently overwrite the other device's edit. Keep
                            // our known base hash so the push/pull sees the remote change and
                            // merges it.
                            const knownHash = ctx.index[path]?.hash;
                            let adoptedOwnUpload = false;
                            let remoteChangedMeanwhile =
                                !!knownHash &&
                                !!moved.hash &&
                                knownHash.toLowerCase() !== moved.hash.toLowerCase() &&
                                // this device's own record (journaled at once) already has it
                                ctx.localIndex[path]?.hash?.toLowerCase() !== moved.hash.toLowerCase();
                            // ...unless it is our own upload whose index save was lost to an
                            // app kill: our later edits build on it, and merging them from the
                            // older base turned them into a conflict with our own version.
                            if (remoteChangedMeanwhile && !storesTransformedContent(ctx)) {
                                const h = moved.hash!.toLowerCase();
                                const owner = [path, moveInfo.oldPath].find((p) => isAttemptedUpload(ctx, p, h));
                                if (owner) {
                                    forgetAttemptedVersion(ctx, owner, h);
                                    remoteChangedMeanwhile = false;
                                    adoptedOwnUpload = true;
                                }
                            }
                            if (remoteChangedMeanwhile) {
                                await ctx.log(
                                    `[Smart Push] ${path} changed on another device before the move. Keeping base hash so the change is merged.`,
                                    "info",
                                );
                            }
                            const updatedEntry = {
                                ...ctx.index[path],
                                fileId: moved.id,
                                mtime: moved.mtime,
                                size: moved.size,
                                hash: remoteChangedMeanwhile ? knownHash : moved.hash,
                                // Keep "push" when the known hash is our own upload: the merge
                                // then knows the newer remote may have been built on it.
                                lastAction:
                                    remoteChangedMeanwhile && ctx.localIndex[path]?.lastAction === "push"
                                        ? ("push" as const)
                                        : ("pull" as const),
                                ancestorHash: ctx.localIndex[path]?.ancestorHash || moved.hash,
                                forcePush: false,
                                pendingMove: undefined,
                            };
                            // Adopted a newer cloud version as ours (our upload whose response
                            // was lost): the old ancestor and plaintext hash describe the
                            // version before it, and merging from there made our own edit
                            // conflict with the other devices' edits built on it.
                            if (!remoteChangedMeanwhile && knownHash && moved.hash && adoptedOwnUpload) {
                                updatedEntry.ancestorHash = moved.hash;
                                delete (updatedEntry as { plainHash?: string }).plainHash;
                            }
                            // A merge not uploaded yet keeps its origin: dropped here, the
                            // upload no longer said which version it was built on, and the
                            // device whose upload had replaced that version saved it as a
                            // conflict copy.
                            const mergedFrom = ctx.localIndex[path]?.mergedFrom;
                            ctx.index[path] = updatedEntry;
                            ctx.localIndex[path] = { ...updatedEntry, ...(mergedFrom ? { mergedFrom } : {}) };
                            recordActivity(ctx, "rename", path, moveInfo.oldPath);
                            moveCount++;
                            ctx.startActivity();

                            const oldDir = dirname(moveInfo.oldPath);
                            const newDir = dirname(path);
                            const isMove = oldDir !== newDir;

                            if (isMove) {
                                await ctx.log(
                                    `[Smart Push] Moved: ${moveInfo.oldPath} -> ${path}`,
                                    "debug",
                                );
                                await ctx.notify(
                                    "noticeFileMoved",
                                    `${basename(moveInfo.oldPath)} → ${newName}`,
                                );
                            } else {
                                await ctx.log(
                                    `[Smart Push] Renamed: ${moveInfo.oldPath} -> ${path}`,
                                    "debug",
                                );
                                await ctx.notify(
                                    "noticeFileRenamed",
                                    `${basename(moveInfo.oldPath)} -> ${newName}`,
                                );
                            }
                            // Don't return — fall through to hash check.
                        } catch (e) {
                            // Still in the cloud (or unknown): the move may even have been
                            // applied (response lost). Uploading instead updated the file by
                            // id wherever it was, under a name this device no longer uses,
                            // and the note ended up under two names. Retry the move.
                            let remote: CloudFile | null | undefined;
                            try {
                                remote = await ctx.adapter.getFileMetadataById(indexEntry.fileId, path);
                            } catch {
                                remote = undefined;
                            }
                            if (remote !== null) {
                                ctx.dirtyPaths.set(path, Date.now());
                                await ctx.log(
                                    `[Smart Push] Move failed for ${path}: ${String(e)}. Retrying it next sync.`,
                                    "warn",
                                );
                                return;
                            }
                            await ctx.log(
                                `[Smart Push] Move API failed for ${path}, falling back to re-upload: ${String(e)}`,
                                "warn",
                            );
                            // Gone from the cloud (deleted on another device): the upload
                            // below makes a new file. With the entry kept, it went to the
                            // deleted file's id and failed on every sync from then on.
                            delete ctx.index[path];
                            delete ctx.localIndex[path];
                        }
                    }

                    try {
                        const dirtyAt = ctx.dirtyPaths.get(path);

                        const content = await ctx.vault.readBinary(path);
                        const statAfterRead = await ctx.vault.stat(path);
                        const mtimeAfterRead = statAfterRead?.mtime ?? stat.mtime;

                        const currentHash = contentFingerprint(content);
                        const localIndexEntry = ctx.localIndex[path];

                        let alreadyOnRemoteFile: CloudFile | null = null;
                        let remoteLookup: CloudFile | null | undefined = undefined;
                        if (!localIndexEntry) {
                            try {
                                alreadyOnRemoteFile = await ctx.adapter.getFileMetadata(path);
                                remoteLookup = alreadyOnRemoteFile;
                            } catch {
                                // ignore: treated as not on remote
                            }
                        }

                        const { localHash: computedHash, compareHash: baseHash } = await computeLocalHash(
                            ctx, content, localIndexEntry || {}, currentHash,
                        );
                        const contentMatches = baseHash
                            ? computedHash === baseHash.toLowerCase()
                            : false;

                        if (
                            contentMatches &&
                            localIndexEntry?.lastAction !== "merge" &&
                            !localIndexEntry.forcePush
                        ) {
                            ctx.localIndex[path].mtime = mtimeAfterRead;
                            if (ctx.index[path]) {
                                ctx.index[path].mtime = mtimeAfterRead;
                            }
                            if (ctx.dirtyPaths.get(path) === dirtyAt) {
                                ctx.dirtyPaths.delete(path);
                            }
                            await ctx.log(`[Smart Push] Skipped (${storesTransformedContent(ctx) ? "plainHash" : "hash"} match): ${path}`, "debug");
                            return;
                        } else if (
                            !localIndexEntry &&
                            alreadyOnRemoteFile?.hash &&
                            cloudHashMatches(ctx.adapter, alreadyOnRemoteFile.hash, currentHash)
                        ) {
                            const entry = {
                                fileId: alreadyOnRemoteFile.id,
                                mtime: mtimeAfterRead,
                                size: content.byteLength,
                                hash: alreadyOnRemoteFile.hash,
                                lastAction: "pull" as const,
                                ancestorHash: alreadyOnRemoteFile.hash,
                            };
                            ctx.index[path] = entry;
                            ctx.localIndex[path] = { ...entry };
                            if (ctx.dirtyPaths.get(path) === dirtyAt) {
                                ctx.dirtyPaths.delete(path);
                            }
                            // The shared index must list it: a device joining later starts its
                            // change feed after this file, and only finds it in the index.
                            markIndexUploadOwed(ctx);
                            await ctx.log(`[Smart Push] Adopted existing remote file: ${path}`, "info");
                            return;
                        }

                        uploadQueue.push({
                            path,
                            mtime: mtimeAfterRead,
                            size: content.byteLength,
                            content,
                            dirtyAt,
                            remoteLookup,
                            hash: currentHash,
                        });
                    } catch (e) {
                        await ctx.log(
                            `[Smart Push] Failed to read ${path} for hash check: ${String(e)}`,
                            "error",
                        );
                    }
                }
            } else {
                if (ctx.localIndex[path]) {
                    if (
                        inConfigDir(path) ||
                        !ctx.localIndex[path].fileId ||
                        confirmMissingForDeletion(ctx, path)
                    ) {
                        deleteQueue.push(path);
                    } else {
                        await ctx.log(
                            `[Smart Push] ${path} is missing but no deletion was reported yet. Waiting one sync (it may have been renamed).`,
                            "debug",
                        );
                    }
                } else if (!ctx.index[path]) {
                    // Created (and maybe renamed) then deleted before it was ever synced:
                    // nothing exists anywhere, so the dirty mark would otherwise stay forever
                    // and every following sync would run a push for it.
                    ctx.dirtyPaths.delete(path);
                    await ctx.log(`[Smart Push] Dropped never-synced deleted path: ${path}`, "debug");
                }
            }
        }
    };
    /** Folder moves that failed (network): tried again next sync, the notes inside with them */
    const heldFolderMoves: string[] = [];
    // Folder moves first, one at a time and outer folder first: a note moved with its
    // folder must find the folder under its new name. Run alongside, it looked for the
    // new folder before the move and created a second folder of that name on Drive.
    const folderMoves = dirtyPathsSnapshot
        .filter((p) => ctx.pendingFolderMoves.has(p) && !underPlannedFolder(p))
        .sort((a, b) => a.length - b.length);
    for (const path of folderMoves) await processDirtyPath(path);
    for (const path of dirtyPathsSnapshot) {
        if (underPlannedFolder(path) || folderMoves.includes(path)) continue;
        if (heldFolderMoves.some((h) => path.startsWith(h + "/"))) continue;
        dirtyPathTasks.push(() => processDirtyPath(path));
    }
    if (dirtyPathTasks.length > 0) {
        await runParallel(dirtyPathTasks, 20);
    }

    // === Plan -> review -> execute: nothing destructive has run yet ===
    const planned: PlannedChange[] = [
        ...plannedFolders.map((f): PlannedChange => ({
            action: "delete-remote",
            path: f.path,
            kind: "folder",
            contains: f.contains,
        })),
        ...deleteQueue.map((path): PlannedChange => ({ action: "delete-remote", path, kind: "file" })),
        ...uploadQueue
            .filter((f) => ctx.index[f.path]?.fileId)
            .map((f): PlannedChange => ({ action: "overwrite-remote", path: f.path, kind: "file" })),
    ];
    const decision = await reviewPlan(ctx, { step: "push", changes: planned });

    let declinedFolders: string[];
    ({ folderDeletedCount, declined: declinedFolders } = await executeFolderDeletions(ctx, plannedFolders, decision));

    // A folder whose removal failed (retried next sync) or was declined because it
    // holds notes not deleted here: handle its contents one by one, as when folder
    // deletions ran before the per-file loop. Left to a later push, a declined folder
    // absent here was planned as a whole again each time, and its notes never went.
    const failedFolders = plannedFolders.filter(
        (f) =>
            decision.allows("delete-remote", f.path) &&
            (ctx.deletedFolders.has(f.path) || declinedFolders.includes(f.path)),
    );
    if (failedFolders.length > 0) {
        const inside = Array.from(ctx.dirtyPaths.keys()).filter((p) =>
            failedFolders.some((f) => p.startsWith(f.path + "/")),
        );
        await runParallel(
            inside.map((p) => () => processDirtyPath(p)),
            20,
        );
    }

    // Held changes stay marked as changed and are planned again next sync
    for (let i = deleteQueue.length - 1; i >= 0; i--) {
        if (!decision.allows("delete-remote", deleteQueue[i])) deleteQueue.splice(i, 1);
    }
    for (let i = uploadQueue.length - 1; i >= 0; i--) {
        if (!decision.allows("overwrite-remote", uploadQueue[i].path)) uploadQueue.splice(i, 1);
    }

    const thresholdBytes = getThresholdBytes(ctx);
    const inlineUploadQueue: typeof uploadQueue = [];
    let deferredCount = 0;

    if (thresholdBytes > 0) {
        for (const file of uploadQueue) {
            const isMetadata = file.path === ctx.pluginDataPath;
            const isMergeResult = ctx.localIndex[file.path]?.lastAction === "merge";
            const handedBack = takeHandBack(ctx, file.path);
            if (!isMetadata && !isMergeResult && !handedBack && file.size > thresholdBytes) {
                const snapshotHash = file.hash;
                ctx.backgroundTransferQueue.enqueue({
                    id: generateTransferId("push"),
                    direction: "push",
                    path: file.path,
                    size: file.size,
                    priority: TransferPriority.NORMAL,
                    status: "pending",
                    retryCount: 0,
                    createdAt: Date.now(),
                    content: file.content,
                    mtime: file.mtime,
                    snapshotHash,
                });
                markPendingTransfer(ctx, file.path, "push", snapshotHash);
                deferredCount++;
                await ctx.log(
                    `[Smart Push] Deferred to background (${formatSize(file.size)}): ${file.path}`,
                    "info",
                );
            } else {
                inlineUploadQueue.push(file);
            }
        }
    } else {
        inlineUploadQueue.push(...uploadQueue);
    }

    const totalOps = inlineUploadQueue.length + deleteQueue.length;
    if (totalOps === 0 && folderDeletedCount === 0 && moveCount === 0 && deferredCount === 0) {
        await ctx.log("[Smart Push] No changes after filtering.", "debug");
        await settleOwedIndexUpload(ctx);
        return false;
    }

    if (totalOps === 0 && deferredCount > 0 && folderDeletedCount === 0 && moveCount === 0) {
        await ctx.log(
            `[Smart Push] All ${deferredCount} file(s) deferred to background transfer.`,
            "info",
        );
        return true;
    }

    ctx.progress?.plan(
        "push",
        inlineUploadQueue.map((f) => ({ path: f.path, size: f.size })),
    );
    ctx.startActivity();

    try {
        const foldersToCreate = new Set<string>();
        for (const file of uploadQueue) {
            // An edit of a file the cloud has goes to that file by id, wherever it is.
            // Its folder looked up by name was gone when another device had just moved
            // it: made again, the old folder came back (empty) next to the moved one.
            const known = ctx.index[file.path];
            if (known?.fileId && !known.pendingMove) continue;
            const parts = file.path.split("/");
            for (let i = 1; i < parts.length; i++) {
                foldersToCreate.add(parts.slice(0, i).join("/"));
            }
        }

        if (foldersToCreate.size > 0) {
            const sortedFolders = Array.from(foldersToCreate).sort((a, b) => a.length - b.length);
            await noteFoldersInCloud(ctx, await ctx.adapter.ensureFoldersExist(sortedFolders));
        }

        const tasks: (() => Promise<void>)[] = [];
        let completed = 0;

        // Write-ahead record of what we are about to upload. If the app is killed
        // after an upload reached the server but before the index was saved, the
        // next start recognises the cloud version as our own (not another device's
        // edit) instead of turning the local note into a conflict copy.
        const toRecord = inlineUploadQueue.filter((f) => f.hash && f.path !== ctx.pluginDataPath);
        if (toRecord.length > 0) {
            for (const f of toRecord) recordAttemptedUpload(ctx, f.path, f.hash);
            // The shared index that will list these files is owed from now on: killed
            // after the uploads but before the index upload, the restarted app had
            // nothing to push and the other devices never learned of the files.
            markIndexUploadOwed(ctx);
            await saveIndex(ctx);
        }

        for (const file of inlineUploadQueue) {
            tasks.push(async () => {
                const taskStartTime = Date.now();
                let uploadStarted = false;
                ctx.backgroundTransferQueue.markInlineStart(file.path, "push", file.size);
                try {
                    const currentStat = await ctx.vault.stat(file.path);
                    if (!currentStat) {
                        // Renamed or deleted since it was queued. The rename/delete handler
                        // already moved the index entry and the dirty mark to the new path;
                        // uploading here would hit a "conflict" (no base any more) and pull
                        // the file back under its old name, duplicating the note.
                        await ctx.log(
                            `[Smart Push] Skipped (renamed or deleted during sync): ${file.path}`,
                            "debug",
                        );
                        return;
                    }
                    if (currentStat.mtime !== file.mtime) {
                        ctx.dirtyPaths.set(file.path, Date.now());
                        await ctx.log(
                            `[Smart Push] Skipped (modified during sync): ${file.path}`,
                            "debug",
                        );
                        return;
                    }

                    let remoteMeta: CloudFile | null = null;
                    try {
                        const params = {
                            fileId: ctx.index[file.path]?.fileId ?? ctx.localIndex[file.path]?.fileId,
                            path: file.path,
                        };
                        // A failed lookup must NOT be treated as "not on remote": uploading
                        // without the conflict check below would silently overwrite another
                        // device's newer version (by fileId), or create a second file with
                        // the same name (by path). Leave the file dirty and retry next sync.
                        if (!params.fileId && file.remoteLookup) {
                            // Already looked up by path moments ago during the hash check.
                            // A "not found" is NOT reused: the queue may have waited a while,
                            // and if another device created the same name meanwhile, the
                            // upload (which updates an existing file by path) would overwrite
                            // that device's new note without any conflict check.
                            remoteMeta = file.remoteLookup;
                        } else if (params.fileId) {
                            remoteMeta = await ctx.adapter.getFileMetadataById(
                                params.fileId,
                                file.path,
                            );
                        } else {
                            remoteMeta = await ctx.adapter.getFileMetadata(file.path);
                        }
                        // The cloud file at this name belongs to another note here (our own
                        // move of it away from this name ran in this push, after the lookup).
                        // Taken as a remote edit of this new note, the conflict path pulled
                        // that note in under this name: a third copy once it was renamed.
                        const ownedElsewhere = (id: string | undefined) =>
                            !!id &&
                            Object.entries(ctx.index).some(([p, e]) => p !== file.path && e.fileId === id);
                        if (!params.fileId && remoteMeta && ownedElsewhere(remoteMeta.id)) {
                            if (remoteMeta === file.remoteLookup) {
                                remoteMeta = await ctx.adapter.getFileMetadata(file.path);
                            }
                            if (remoteMeta && ownedElsewhere(remoteMeta.id)) {
                                // Still there: our move has not reached the cloud. Uploading by
                                // name would overwrite that note; push this one next sync.
                                ctx.dirtyPaths.set(file.path, Date.now());
                                await ctx.log(
                                    `[Smart Push] ${file.path}: the cloud file of that name is another note here, moving away. Pushing it next sync.`,
                                    "info",
                                );
                                return;
                            }
                        }

                        if (remoteMeta) {
                            const lastKnownHash = ctx.localIndex[file.path]?.hash;
                            const remoteHash = remoteMeta.hash;

                            if (
                                remoteHash &&
                                (!lastKnownHash ||
                                    lastKnownHash.toLowerCase() !== remoteHash.toLowerCase())
                            ) {
                                const mergedOnto = ctx.localIndex[file.path]?.ancestorHash;
                                if (
                                    ctx.localIndex[file.path]?.lastAction === "merge" &&
                                    !!mergedOnto &&
                                    mergedOnto.toLowerCase() === remoteHash.toLowerCase()
                                ) {
                                    // The merge result was built on exactly this remote version.
                                    // If the remote moved on since (another device pushed after
                                    // our merge released its lock), uploading would drop that
                                    // device's edit: take the conflict path below instead, which
                                    // merges again on top of the newer remote.
                                    await ctx.log(
                                        `[Smart Push] Allowing push of merged file (hash mismatch expected): ${file.path}`,
                                        "debug",
                                    );
                                } else if (
                                    !storesTransformedContent(ctx) &&
                                    isAttemptedUpload(ctx, file.path, remoteHash)
                                ) {
                                    // The remote version is our own earlier upload whose result
                                    // was never recorded (response lost, or the app was killed
                                    // right after it). Not another device's edit: no conflict.
                                    await ctx.log(
                                        `[Smart Push] Remote version of ${file.path} is our own unrecorded upload. Updating it.`,
                                        "info",
                                    );
                                } else {
                                    await ctx.log(
                                        `[Smart Push] CONFLICT DETECTED: Remote changed for ${file.path}`,
                                        "warn",
                                    );
                                    await ctx.log(
                                        `[Smart Push] Local Base: ${lastKnownHash?.substring(0, 8)}, Remote: ${remoteHash.substring(0, 8)}`,
                                        "warn",
                                    );

                                    await ctx.log(
                                        `[Smart Push] [Deadlock Breaking] Attempting immediate pull/merge for ${file.path}...`,
                                        "debug",
                                    );
                                    if (!(await ctx.vault.exists(file.path))) {
                                        // Renamed/deleted while we were checking: pulling now
                                        // would resurrect the old path next to the new one.
                                        return;
                                    }
                                    if (
                                        remoteMeta.path &&
                                        remoteMeta.path !== file.path &&
                                        !ctx.index[file.path]?.pendingMove &&
                                        isDeviceExcluded(ctx, remoteMeta.path)
                                    ) {
                                        // Moved elsewhere to where this device does not sync: for
                                        // this device the note left the sync. Following the rename
                                        // stranded our edit there (never uploaded). Edit beats
                                        // deletion: our copy stays and is uploaded as a new note.
                                        delete ctx.index[file.path];
                                        delete ctx.localIndex[file.path];
                                        ctx.dirtyPaths.set(file.path, Date.now());
                                        await ctx.log(
                                            `[Smart Push] ${file.path} was moved to ${remoteMeta.path}, which this device does not sync. Keeping our edited copy as a new note.`,
                                            "info",
                                        );
                                        return;
                                    }
                                    if (
                                        remoteMeta.path &&
                                        remoteMeta.path !== file.path &&
                                        !ctx.index[file.path]?.pendingMove &&
                                        !ctx.index[remoteMeta.path] &&
                                        !(await ctx.vault.exists(remoteMeta.path))
                                    ) {
                                        // Another device also renamed the note. Pulling now would
                                        // write the new name next to ours and strand our edit
                                        // under the old one. Follow the rename; the next cycle
                                        // merges the content at the new path.
                                        await renameLocal(ctx, file.path, remoteMeta.path);
                                        moveIndexEntry(ctx, file.path, remoteMeta.path);
                                        ctx.dirtyPaths.set(remoteMeta.path, Date.now());
                                        await ctx.log(
                                            `[Smart Push] ${file.path} was renamed to ${remoteMeta.path} on another device. Following the rename before merging.`,
                                            "info",
                                        );
                                        return;
                                    }
                                    const resolved = await pullFileSafely(ctx, remoteMeta, "Push Conflict");

                                    // Upload only a merge result built on THIS remote version.
                                    // lastAction may already have been "merge" before the pull
                                    // (an older merge); if the pull failed or produced something
                                    // else, uploading here would overwrite the remote blindly.
                                    const mergedOntoNow = ctx.localIndex[file.path]?.ancestorHash;
                                    if (
                                        resolved &&
                                        ctx.localIndex[file.path]?.lastAction === "merge" &&
                                        !!mergedOntoNow &&
                                        mergedOntoNow.toLowerCase() === remoteHash.toLowerCase()
                                    ) {
                                        try {
                                            const mergedContent =
                                                await ctx.vault.readBinary(file.path);
                                            const mergedStat = await ctx.vault.stat(
                                                file.path,
                                            );
                                            const mergedFileId =
                                                ctx.index[file.path]?.fileId || remoteMeta.id;

                                            // A lost response may still have been applied: remember
                                            // what we sent, so the version is recognised as ours later
                                            // (and checked for overwriting another device's edit).
                                            const mergedSent = contentFingerprint(mergedContent);
                                            recordAttemptedUpload(ctx, file.path, mergedSent);
                                            await saveLocalIndex(ctx, true); // survives an app kill
                                            const mergedUploaded = await ctx.adapter.uploadFile(
                                                file.path,
                                                mergedContent,
                                                mergedStat?.mtime || Date.now(),
                                                mergedFileId,
                                            );
                                            forgetAttemptedVersion(ctx, file.path, mergedSent);

                                            const mergedPlainHash = await hashContent(mergedContent);

                                            const previousAncestorHash =
                                                ctx.localIndex[file.path]?.ancestorHash;
                                            // The version our merge was made from (see the plain push)
                                            const mergedFromHash = ctx.localIndex[file.path]?.mergedFrom;
                                            const mergedEntry = {
                                                ...(mergedFromHash ? { includes: mergeOrigins(mergedFromHash, previousAncestorHash) } : {}),
                                                fileId: mergedUploaded.id,
                                                mtime: mergedStat?.mtime || Date.now(),
                                                size: mergedUploaded.size,
                                                hash: mergedUploaded.hash,
                                                plainHash: mergedPlainHash,
                                                lastAction: "push" as const,
                                                ancestorHash:
                                                    previousAncestorHash || mergedUploaded.hash,
                                            };
                                            // Renamed by the user while the merged version uploaded?
                                            // The entry moved with the file: update it there, or the
                                            // moved note keeps the old base and the next push sees
                                            // our own upload as another device's edit.
                                            const movedTo = ctx.index[file.path]
                                                ? undefined
                                                : Object.keys(ctx.index).find(
                                                      (p) =>
                                                          ctx.index[p].pendingMove?.oldPath === file.path &&
                                                          ctx.index[p].fileId === mergedUploaded.id,
                                                  );
                                            if (movedTo) {
                                                ctx.index[movedTo] = { ...ctx.index[movedTo], ...mergedEntry };
                                                ctx.localIndex[movedTo] = {
                                                    ...(ctx.localIndex[movedTo] ?? ctx.index[movedTo]),
                                                    ...mergedEntry,
                                                };
                                            } else {
                                                ctx.index[file.path] = mergedEntry;
                                                ctx.localIndex[file.path] = { ...mergedEntry };
                                            }
                                            // Typed into the note while the merged version uploaded?
                                            // (Vault events are suppressed meanwhile.) Keep it dirty
                                            // so that edit is pushed next, instead of dropping it.
                                            const latest = await ctx.vault
                                                .readBinary(file.path)
                                                .catch(() => null);
                                            if (latest && contentFingerprint(latest) !== contentFingerprint(mergedContent)) {
                                                ctx.dirtyPaths.set(file.path, Date.now());
                                            } else if (latest && ctx.dirtyPaths.get(file.path) === file.dirtyAt) {
                                                // Unmarked only when not marked again since (as the plain
                                                // push): deleted meanwhile, the deletion is pushed next.
                                                // Unmarked, it was lost and the note came back.
                                                ctx.dirtyPaths.delete(file.path);
                                            }
                                            ctx.logger.markActionTaken();
                                            completed++;

                                            await ctx.log(
                                                `[Smart Push] [Deadlock Breaking] Merged file uploaded: ${file.path}`,
                                                "notice",
                                            );
                                            await ctx.notify(
                                                "noticeFilePushed",
                                                basename(file.path),
                                            );
                                            if (mergedUploaded.hash && isMergeableText(file.path)) {
                                                await recoverOverwrittenVersion(
                                                    ctx,
                                                    file.path,
                                                    mergedUploaded.id,
                                                    mergedUploaded.hash,
                                                    [previousAncestorHash, remoteMeta.hash],
                                                );
                                            }
                                        } catch (uploadErr) {
                                            await ctx.log(
                                                `[Smart Push] [Deadlock Breaking] Failed to upload merged file: ${file.path} - ${String(uploadErr)}`,
                                                "error",
                                            );
                                        }
                                    }
                                    return;
                                }
                            }
                        }
                    } catch (e) {
                        await ctx.log(
                            `[Smart Push] Pre-upload check failed for ${file.path}, will retry next sync: ${String(e)}`,
                            "warn",
                        );
                        return;
                    }

                    const targetFileId = remoteMeta?.id || ctx.index[file.path]?.fileId;

                    // Read before the upload: a rename during it moves the entry away
                    const previousAncestorHash = ctx.localIndex[file.path]?.ancestorHash;
                    const previousHash = ctx.localIndex[file.path]?.hash;
                    uploadStarted = true;
                    const uploaded = await ctx.adapter.uploadFile(
                        file.path,
                        file.content,
                        file.mtime,
                        targetFileId,
                        // Checked just now that nothing is at this path: never let the
                        // upload turn into an update of a file another device created since.
                        targetFileId ? undefined : { createOnly: true },
                    );
                    forgetAttemptedUpload(ctx, file.path);

                    const plainHash = await hashContent(file.content);

                    // The version our merge was made from (the index upload adds those the
                    // merged remote version carried)
                    const mergedFrom = ctx.localIndex[file.path]?.mergedFrom;
                    const includes = mergedFrom ? mergeOrigins(mergedFrom, previousAncestorHash) : [];
                    const entry = {
                        fileId: uploaded.id,
                        mtime: file.mtime,
                        size: uploaded.size,
                        hash: uploaded.hash,
                        plainHash: plainHash,
                        lastAction: "push" as const,
                        ancestorHash: previousAncestorHash || uploaded.hash,
                        ...(includes.length > 0 ? { includes } : {}),
                    };
                    if (await reconcileVanishedAfterUpload(ctx, file.path, file.content, entry)) {
                        // Handled as a rename/delete that happened while uploading. Saved
                        // now: killed before the next save, the restart took the upload
                        // for a deleted note and removed it while the note lived on
                        // under its new name (a second copy once another device edited it).
                        await saveIndex(ctx);
                        // Our upload may still have replaced another device's version made
                        // at the same moment: check it under the note's new name. Skipped,
                        // that device merged onto our upload and its edit was gone.
                        const renamedTo = Object.keys(ctx.index).find(
                            (p) => p !== file.path && ctx.index[p].fileId === uploaded.id,
                        );
                        if (renamedTo && targetFileId && uploaded.hash && isMergeableText(renamedTo)) {
                            await recoverOverwrittenVersion(ctx, renamedTo, uploaded.id, uploaded.hash, [
                                previousAncestorHash,
                                previousHash,
                            ]);
                        }
                    } else {
                        ctx.index[file.path] = entry;
                        ctx.localIndex[file.path] = { ...entry };
                        // Journal it now: the attempt record is gone, and killed before the
                        // index save the restarted app took this upload for another device's
                        // edit (our later edits then conflicted with our own version).
                        await saveLocalIndex(ctx);
                        const priorRun = takePriorRunAttempts(ctx, file.path);
                        forgetAttemptedUpload(ctx, file.path);
                        noteUploadedForRetention(ctx, file.path, uploaded.id);
                        recordActivity(ctx, targetFileId ? "edit" : "create", file.path);

                        if (ctx.dirtyPaths.get(file.path) === file.dirtyAt) {
                            ctx.dirtyPaths.delete(file.path);
                        }
                        if (targetFileId && uploaded.hash && isMergeableText(file.path)) {
                            await recoverOverwrittenVersion(ctx, file.path, uploaded.id, uploaded.hash, [
                                previousAncestorHash,
                                previousHash,
                            ]);
                        }
                        if (!targetFileId && priorRun.length > 0) {
                            // The previous run's create may still land as a second file
                            watchLateDuplicate(ctx, file.path, uploaded.id, priorRun, PRIOR_RUN_LANDING_MS);
                        }
                        if (uploaded.hash && priorRun.length > 0) {
                            watchLateLanding(
                                ctx,
                                file.path,
                                uploaded.id,
                                priorRun,
                                [uploaded.hash, previousAncestorHash, previousHash],
                                PRIOR_RUN_LANDING_MS,
                            );
                        }
                    }

                    ctx.logger.markActionTaken();
                    completed++;
                    await ctx.log(
                        `[Smart Push] [${completed}/${totalOps}] Pushed: ${file.path}`,
                        "notice",
                    );
                    await ctx.notify("noticeFilePushed", basename(file.path));

                    ctx.backgroundTransferQueue.recordInlineTransfer({
                        id: `inline-push-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                        direction: "push",
                        path: file.path,
                        size: file.size,
                        status: "completed",
                        startedAt: taskStartTime,
                        completedAt: Date.now(),
                        transferMode: "inline",
                    });
                } catch (e) {
                    await ctx.log(`[Smart Push] Upload failed: ${file.path} - ${String(e)}`, "error");
                    // A lost response may still have been applied by the server
                    recordAttemptedUpload(ctx, file.path, file.hash);
                } finally {
                    // Never sent: drop the write-ahead record (it was not attempted)
                    if (!uploadStarted) forgetAttemptedVersion(ctx, file.path, file.hash);
                    ctx.backgroundTransferQueue.markInlineEnd(file.path);
                    await releaseLockAfterPush(ctx, file.path);
                }
            });
        }

        const foldersToWipe = new Set<string>();
        const filesToWipeSimpler: string[] = [];

        for (const path of deleteQueue) {
            const parts = path.split("/");
            let highestIgnoredParent: string | null = null;

            for (let i = 1; i < parts.length; i++) {
                const parentPath = parts.slice(0, i).join("/");
                // Only folders no device may sync: a folder left out by this device's
                // settings may hold files other devices sync.
                if (isAlwaysForbiddenOnRemote(parentPath + "/")) {
                    highestIgnoredParent = parentPath;
                    break;
                }
            }

            if (highestIgnoredParent) {
                foldersToWipe.add(highestIgnoredParent);
            } else {
                filesToWipeSimpler.push(path);
            }
        }

        for (const folderPath of foldersToWipe) {
            tasks.push(async () => {
                try {
                    const meta = await ctx.adapter.getFileMetadata(folderPath);
                    if (meta && meta.id) {
                        await removeRemote(
                            ctx,
                            { id: meta.id, path: folderPath, kind: "folder" },
                            "excluded-cleanup",
                        );
                        await ctx.log(
                            `[Smart Push] [Folder Wipe] Deleted ignored folder: ${folderPath}`,
                            "debug",
                        );

                        const prefix = folderPath + "/";
                        const allPaths = new Set([
                            ...Object.keys(ctx.index),
                            ...Object.keys(ctx.localIndex),
                        ]);
                        for (const path of allPaths) {
                            if (path.startsWith(prefix)) {
                                delete ctx.index[path];
                                delete ctx.localIndex[path];
                                ctx.dirtyPaths.delete(path);
                            }
                        }
                        ctx.logger.markActionTaken();
                        completed++;
                    }
                } catch (e) {
                    await ctx.log(
                        `[Smart Push] [Folder Wipe] Failed to wipe folder ${folderPath}: ${String(e)}`,
                        "error",
                    );
                }
            });
        }

        for (const path of filesToWipeSimpler) {
            tasks.push(async () => {
                try {
                    const entry = ctx.index[path];
                    const sharedBy = entry?.fileId
                        ? Object.keys(ctx.index).find(
                              (p) => p !== path && ctx.index[p]?.fileId === entry.fileId,
                          )
                        : undefined;
                    if (entry && sharedBy) {
                        // Safety net: the remote file is still in use under another local
                        // path (rename/move). Deleting it by id would delete that note too.
                        delete ctx.index[path];
                        delete ctx.localIndex[path];
                        ctx.dirtyPaths.delete(path);
                        await ctx.log(
                            `[Smart Push] Not deleting ${path} remotely: its file is now ${sharedBy}.`,
                            "warn",
                        );
                    } else if (entry) {
                        // Deleting is by file id, and the id may now hold something else:
                        // another device may have edited it, or moved another note onto
                        // it. Check first, and let the newer edit win over our delete.
                        const remote = await ctx.adapter.getFileMetadataById(entry.fileId, path);
                        if (
                            remote &&
                            entry.hash &&
                            remote.hash &&
                            remote.hash.toLowerCase() !== entry.hash.toLowerCase()
                        ) {
                            delete ctx.index[path];
                            delete ctx.localIndex[path];
                            ctx.dirtyPaths.delete(path);
                            await ctx.log(
                                `[Smart Push] Not deleting ${path} remotely: it was changed on another device after our last sync. Restoring ${remote.path}.`,
                                "warn",
                            );
                            await pullFileSafely(ctx, remote, "Smart Push");
                            return;
                        }
                        if (remote) {
                            await removeRemote(
                                ctx,
                                { id: entry.fileId, path, kind: "file" },
                                "user-file",
                            );
                            noteDeletionMark(ctx, entry.fileId, remote.hash ?? entry.hash, {
                                path,
                                plain: entry.plainHash ?? entry.hash,
                            });
                            recordActivity(ctx, "delete", path);
                        }
                        delete ctx.index[path];
                        delete ctx.localIndex[path];
                        // A new note made under the same name while the delete was on
                        // its way is marked dirty: keep that mark, or the new note was
                        // never uploaded (and a pull later wrote over it).
                        if (!(await ctx.vault.exists(path))) ctx.dirtyPaths.delete(path);
                        clearDeleteIntent(ctx, path);

                        ctx.logger.markActionTaken();
                        completed++;
                        await ctx.log(
                            `[Smart Push] [${completed}/${totalOps}] Deleted remote: ${path}`,
                            "notice",
                        );
                        await ctx.notify("noticeFileTrashed", basename(path));
                    } else {
                        delete ctx.localIndex[path];
                        ctx.dirtyPaths.delete(path);
                        await ctx.log(
                            `[Smart Push] Cleaned up zombie entry (local only): ${path}`,
                            "debug",
                        );
                    }
                } catch (e) {
                    // Still the user's deletion: the retry must not wait for a rename
                    // event again (meanwhile the file counted as vanished, and pulls of
                    // it were held back).
                    if (ctx.index[path]) noteDeleteIntent(ctx, path);
                    await ctx.log(`[Smart Push] Delete failed: ${path} - ${String(e)}`, "error");
                }
            });
        }

        await runParallel(tasks, ctx.settings.concurrency);

        if (ctx.forceCleanupNextSync && (cleanupRequests.get(ctx) ?? 0) === cleanupSeen) {
            ctx.forceCleanupNextSync = false;
            await ctx.log("[Smart Push] Full cleanup scan completed and flag reset.", "debug");
        }

        await uploadRemoteIndex(ctx);

        if (completed > 0) {
            await ctx.notify("noticePushCompleted", completed.toString());
        }
        if (deferredCount > 0) {
            await ctx.log(
                `[Smart Push] ${deferredCount} large file(s) queued for background transfer.`,
                "info",
            );
        }
        return true;
    } finally {
        // nothing to clean up
    }
}

/**
 * Two NEW dirty paths that differ only in case / Unicode form. On macOS the same
 * file is often reported under both spellings (created as NFC, listed as NFD), and
 * uploading each made two cloud files out of one note; on Linux they are two notes
 * that would overwrite each other on Windows/macOS. Same content: keep one spelling.
 * Different content: rename the later one before it reaches the cloud.
 */
async function collapseCollidingNewPaths(ctx: SyncContext): Promise<void> {
    const firstByKey = new Map<string, string>();
    for (const path of Array.from(ctx.dirtyPaths.keys())) {
        if (ctx.index[path] || isManagedSeparately(path)) continue;
        const key = pathKey(path);
        const first = firstByKey.get(key);
        if (first === undefined) {
            firstByKey.set(key, path);
            continue;
        }
        try {
            if (!(await ctx.vault.exists(path))) continue;
            if (!(await ctx.vault.exists(first))) {
                firstByKey.set(key, path);
                continue;
            }
            const [a, b] = [await ctx.vault.readBinary(first), await ctx.vault.readBinary(path)];
            if (contentFingerprint(a) === contentFingerprint(b)) {
                // Keep the spelling the disk lists: the other one only reaches the
                // same file because the disk ignores case / Unicode form.
                // (The folder part may be spelled differently again: compare the file name.)
                const onDisk = ctx.vault.getFiles().find((f) => pathKey(f.path) === key)?.path;
                const listed = (p: string) =>
                    onDisk !== undefined && (p === onDisk || basename(p) === basename(onDisk));
                const [keep, drop] = listed(path) && !listed(first) ? [path, first] : [first, path];
                ctx.dirtyPaths.delete(drop);
                firstByKey.set(key, keep);
                await ctx.log(`[Smart Push] ${drop} is the same note as ${keep}. Syncing it once.`, "debug");
                continue;
            }
            const newPath = await freeCollisionPath(ctx, path);
            await renameLocal(ctx, path, newPath);
            ctx.dirtyPaths.delete(path);
            ctx.dirtyPaths.set(newPath, Date.now());
            await ctx.log(
                `[Smart Push] ${path} has the same name as ${first} on Windows/macOS. Renamed it to ${newPath}.`,
                "warn",
            );
        } catch (e) {
            await ctx.log(`[Smart Push] Could not check ${path} for a name collision: ${String(e)}`, "warn");
        }
    }
}
