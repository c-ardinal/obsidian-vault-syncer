import { CloudAdapter, VaultFolderSwapError } from "../types/adapter";
import { remoteDeletionOf } from "../sync-manager/remote-deletion";
import { ICryptoEngine } from "../encryption/interfaces";
import { converterAmong, MIGRATION_LOCK_FILENAME, MIGRATION_LOCK_STALE_MS, VaultLockService } from "./vault-lock-service";
import type { LocalFileIndex } from "../sync-manager/types";
import { EncryptedAdapter } from "../encryption/encrypted-adapter";
import { DecryptionError } from "../encryption/errors";
import { trashAdapterOf } from "../sync-manager/remote-trash";
import {
    getLocalFiles,
    shouldIgnore,
    isManagedSeparately,
    isAlwaysForbiddenOnRemote,
    runParallel,
    hashContent,
    ensureLocalFolder,
} from "../sync-manager/file-utils";
import { freeConflictCopyPath } from "../sync-manager/conflict-resolution";
import { markDeleted, saveIndex, saveLocalIndex } from "../sync-manager/state";
import { SyncContext } from "../sync-manager/context";
import { onlyThisDeviceRecorded } from "../sync-manager/device-registry";
import { conversionBaseOf, parseConversionBase, restoreKnownVaultRoot } from "../sync-manager/vault-folder";
import { deletedVersionKnown, forgetDeletionMarks, markIndexUploadOwed, refreshDeletionMarks, relistForOthersAdd } from "../sync-manager/sync-helpers";
import { REMOTE_FILES } from "../sync-manager/remote-layout";

interface MigrationProgress {
    current: number;
    total: number;
    fileName: string;
}

/** The old folder kept after a conversion, and what the catch-up read from it */
export interface PendingBackupCleanup {
    backupName: string;
    backupId: string;
    /** Cloud hash of each file of the old folder when the catch-up read it */
    scan: Record<string, string>;
    /**
     * Plaintext hash of the version of each file the catch-up left here: a local
     * file still at it was not changed on this device since.
     */
    base: Record<string, string>;
    /** Cloud id of each file of the old folder when the catch-up read it */
    ids?: Record<string, string>;
    /** The converted vault's file of each path at the swap: cloud id and hash */
    converted?: Record<string, { id: string; hash: string }>;
    /**
     * The old folder is a vault of the add-on (the run stopped the add-on): its
     * files and the trash's copies read only with the key this device held
     */
    oldUsesAddon?: boolean;
    /**
     * The old folder cannot be opened (a rebuild): it goes to the cloud's trash
     * as it is, nothing is taken from it. The record still tells how far the
     * swap got (see recoverInterruptedSwap).
     */
    unreadable?: boolean;
    /** Late versions the cleanup could not bring in (ConversionBase.skipped) */
    skipped?: Record<string, string>;
    /** The old folder is gone, the trash still holds copies made before the conversion (see convertTrash) */
    trashPending?: boolean;
    /** Copies in the trash already converted, whose old file is still to delete: old id -> new id */
    trashDone?: Record<string, string>;
    /**
     * Late versions the cleanup took into this device's vault, not yet on the
     * cloud: path -> content hash. The cleanup is finished only once the sync has
     * sent them; until then a device that follows still finds them in the old folder.
     */
    taken?: Record<string, string>;
}

/**
 * What a run makes of the vault. Every kind builds the new vault in a folder of
 * its own and swaps it in (see finalizeMigration); they differ in what the new
 * vault is and in what can be read from the old one.
 * - convert: a vault without the add-on becomes one with it (the old folder is
 *   read as it is)
 * - decrypt: the add-on stops; the vault becomes one without it (the old folder
 *   is read with the key this device holds)
 * - rebuild-addon / rebuild-plain: the old vault cannot be opened any more (its
 *   vault-lock is lost and no password, recovery code or copy opens it): the
 *   vault is built anew from this device's files, with a new password or
 *   without the add-on. Nothing of the old folder can be read; it goes to the
 *   cloud's trash.
 */
export type ConversionKind = "convert" | "decrypt" | "rebuild-addon" | "rebuild-plain";

export class MigrationService {
    private kind: ConversionKind = "convert";
    /** A run was started and not finished or given up (see begin) */
    private running = false;
    private pendingLockBlob: string | null = null;
    /**
     * Cloud hash of every file as this device last synced it, taken before the
     * conversion rewrites the index: a vault file whose cloud hash differs at
     * the end was changed by another device (see catchUpOtherDevices).
     */
    private syncedHashes = new Map<string, string | undefined>();
    /** Paths with local edits not yet pushed when the conversion started */
    private dirtyAtStart = new Set<string>();
    /**
     * Plaintext hash of every file as this device last synced it. A file counts
     * as untouched here only when its converted copy is still that version: an
     * edit made after the conversion started, but before the file was read,
     * is in the converted copy and must not be replaced by another device's.
     */
    private syncedPlainHashes = new Map<string, string | undefined>();
    /** What the catch-up read from the old folder (see finishBackupCleanup) */
    private scan: Record<string, string> = {};
    private scanBase: Record<string, string> = {};
    private scanIds: Record<string, string> = {};
    /**
     * The index of the converted vault, built file by file during the run and
     * put in place of the device's indexes only once the folders are swapped.
     * Until then the device's own indexes describe the old folder: a run that
     * fails, is given up or dies with the app leaves them as they were.
     */
    private conv: LocalFileIndex = {};
    /**
     * Files of the vault this device leaves out by its own settings (they sync
     * between the other devices): converted from cloud to cloud, never held
     * here. Part of the converted vault's shared index, not of this device's own.
     */
    private carried: LocalFileIndex = {};
    /**
     * Every version this run uploaded into the converted vault: path -> content
     * (plain hash) -> its cloud hash there (see ConversionBase.versions)
     */
    private uploaded: Record<string, Record<string, string>> = {};
    /** Cloud ids of the migration lock(s) this run created */
    private ownLockIds: string[] = [];
    /** The vault folder as it was when this run started */
    private startRootId: string | null = null;
    /** undefined until read from disk */
    private pendingCleanup: PendingBackupCleanup | null | undefined = undefined;
    private cleanupRunning = false;
    /** The folders were looked at since the app started (see recoverInterruptedSwap) */
    private swapChecked = false;
    /** The last cleanup took late versions that the sync after it has to send first */
    cleanupWaitsForSync = false;
    public isMigrating = false;
    public currentProgress: MigrationProgress | null = null;

    constructor(
        private baseAdapter: CloudAdapter,
        private lockService: VaultLockService,
        private ctx: SyncContext,
    ) {
        this.guardVaultFolderCreation();
    }

    private get engine(): ICryptoEngine {
        if (!this.ctx.cryptoEngine) {
            throw new Error("E2EE Engine not loaded.");
        }
        return this.ctx.cryptoEngine;
    }

    /** Convert the vault for the add-on (the add-on's setup). `password`: hashed by the add-on. */
    async startMigration(password: string): Promise<CloudAdapter> {
        return this.begin("convert", password);
    }

    /** Stop using the add-on: the vault becomes one without it. This device must be unlocked. */
    async startDecryption(): Promise<CloudAdapter> {
        return this.begin("decrypt", null);
    }

    /**
     * Build the vault anew from this device's files, because nothing opens the
     * old one any more: with the add-on and a new password, or without it.
     */
    async startRebuild(target: "addon" | "plain", password: string | null): Promise<CloudAdapter> {
        if (target === "addon" && !password) throw new Error("A password is needed to rebuild the vault with the add-on.");
        return this.begin(target === "addon" ? "rebuild-addon" : "rebuild-plain", password);
    }

    /** The kind of the run in progress (or of the last one) */
    get conversionKind(): ConversionKind {
        return this.kind;
    }

    private get targetUsesAddon(): boolean {
        return this.kind === "convert" || this.kind === "rebuild-addon";
    }

    /**
     * The old folder as its files read (plain content), or null when nothing of
     * it can be read (a rebuild).
     */
    private oldReader(adapter: CloudAdapter = this.baseAdapter): CloudAdapter | null {
        if (this.kind === "convert") return adapter;
        if (this.kind === "decrypt") return new EncryptedAdapter(adapter, this.engine, 0);
        return null;
    }

    /**
     * Start a run.
     * 1. Create migration.lock
     * 2. Prepare the adapter of the temporary folder (what it writes is stored
     *    the way the new vault stores its files).
     */
    /** The vault had a vault-lock when this run began (stop, or a rebuild over a damaged lock) */
    private lockAtStart = false;

    private async begin(kind: ConversionKind, password: string | null): Promise<CloudAdapter> {
        if (this.ctx.syncState !== "IDLE") {
            throw new Error(
                `Cannot start migration: Sync engine is in ${this.ctx.syncState} state.`,
            );
        }
        const hasLock = await this.lockService.checkForLockFile();
        this.lockAtStart = hasLock;
        if (kind === "convert" && hasLock) {
            throw new Error("Vault is already encrypted (vault-lock.vault exists).");
        }
        if (kind === "decrypt" && (!hasLock || !this.ctx.cryptoEngine?.isUnlocked())) {
            throw new Error("The add-on can only be stopped on a device that is unlocked.");
        }
        if ((kind === "convert" || kind === "rebuild-addon") && !password) {
            throw new Error("A password is needed.");
        }

        const existingLock = await this.lockService.getMigrationLock();
        if (existingLock && existingLock.deviceId !== this.ctx.deviceId) {
            // Check if it's very old (24 hours for large vaults)
            const dayAgo = Date.now() - MIGRATION_LOCK_STALE_MS;
            if (existingLock.timestamp > dayAgo) {
                throw new Error(
                    `Another device (${existingLock.deviceId}) is migrating this vault. ` +
                        `Migration lock will expire in ${Math.ceil((existingLock.timestamp + 24 * 3600 * 1000 - Date.now()) / 3600000)} hours.`,
                );
            }
            await this.ctx.log(
                `[Migration] Overriding stale migration lock from device ${existingLock.deviceId} (older than 24 hours)`,
                "warn",
            );
        }

        this.ownLockIds.push((await this.lockService.createMigrationLock(this.ctx.deviceId)).id);
        // The cloud cannot create "only if absent": another device may have left
        // its lock at the same moment. Both read the locks back, and all but one
        // give up before anything is converted.
        const rival = await this.rivalConverter();
        if (rival) {
            await this.removeOwnLocks();
            throw new Error(`Another device (${rival}) is migrating this vault.`);
        }
        this.kind = kind;
        this.running = true;
        this.startRootId = await this.lockService.getFolderId(this.baseAdapter.vaultName);
        this.conv = {};
        this.carried = {};
        this.uploaded = {};
        this.scan = {};
        this.scanBase = {};
        this.scanIds = {};
        this.syncedHashes = new Map(Object.entries(this.ctx.index).map(([p, e]) => [p, e.hash]));
        this.dirtyAtStart = new Set(this.ctx.dirtyPaths?.keys() ?? []);
        this.syncedPlainHashes = new Map(
            Object.entries(this.ctx.localIndex).map(([p, e]) => [p, e.plainHash]),
        );

        this.ctx.syncState = "MIGRATING";
        this.isMigrating = true;

        // initializeNewVault generates the master key
        this.pendingLockBlob = this.targetUsesAddon ? await this.engine.initializeNewVault(password as string) : null;

        const tempAdapter = this.baseAdapter.cloneWithNewVaultName(this.tempName);

        tempAdapter.setLogger((msg: string) => console.debug(`[Migration] ${msg}`));
        if (tempAdapter.initialize) {
            await tempAdapter.initialize();
        }

        return this.targetUsesAddon ? new EncryptedAdapter(tempAdapter, this.engine, 0) : tempAdapter;
    }

    /**
     * A conversion swaps the folders with two renames, and no folder has the
     * vault's name in between. A device that looked for the vault folder then
     * would create an empty one, and the converted folder could not take the
     * name any more. The converted folder waiting next to the place tells: no
     * vault folder is created while one is there. (One older than the lock's
     * life is what an abandoned run left.)
     */
    private guardVaultFolderCreation(): void {
        const prefix = `${this.baseAdapter.vaultName}-Temp-Encrypted-`;
        this.baseAdapter.beforeVaultRootCreate = async (siblings) => {
            const fresh = Date.now() - MIGRATION_LOCK_STALE_MS;
            if (siblings.some((f) => f.name.startsWith(prefix) && f.modifiedTime > fresh)) throw new VaultFolderSwapError();
        };
    }

    /**
     * One temporary folder per device: two devices that got past each other's
     * lock must never write files of two different keys into one folder.
     */
    private get tempName(): string {
        return `${this.baseAdapter.vaultName}-Temp-Encrypted-${this.ctx.deviceId}`;
    }

    /** The other device that converts this vault and goes first, if any */
    private async rivalConverter(): Promise<string | null> {
        const first = converterAmong(await this.lockService.listMigrationLocks(), Date.now());
        return first && first.deviceId !== this.ctx.deviceId ? first.deviceId : null;
    }

    private async removeOwnLocks(): Promise<void> {
        for (const id of this.ownLockIds.splice(0)) {
            try {
                await this.lockService.removeMigrationLockById(id);
            } catch (e) {
                await this.ctx.log(`[Migration] Could not remove the migration lock: ${String(e)}`, "warn");
            }
        }
    }

    /**
     * Give this run up: its temporary folder and its lock go, the device's
     * indexes were never touched. The vault folder is left alone.
     */
    private async abandon(): Promise<void> {
        const tempId = await this.lockService.getFolderId(this.tempName);
        if (tempId) {
            await remoteDeletionOf(this.ctx).remove(
                this.baseAdapter,
                { id: tempId, path: this.tempName, kind: "folder" },
                "maintenance",
            );
        }
        await this.removeOwnLocks();
        this.conv = {};
        this.ctx.syncState = "IDLE";
        this.running = false;
        this.pendingLockBlob = null;
        this.isMigrating = false;
        this.currentProgress = null;
    }

    /**
     * Run the bulk upload of encrypted files.
     */
    async runMigration(
        tempEncryptedAdapter: CloudAdapter,
        onProgress: (p: MigrationProgress) => void,
    ): Promise<void> {
        const files = await getLocalFiles(this.ctx);
        const filteredFiles = files.filter((f) => !shouldIgnore(this.ctx, f.path));
        const total = filteredFiles.length;
        const verificationSamples: Array<{
            path: string;
            originalContent: ArrayBuffer;
            fileId: string;
        }> = [];
        let current = 0;
        const concurrency = this.ctx.settings.concurrency || 5;

        const tasks = filteredFiles.map((file) => async () => {
            const p = { current: ++current, total, fileName: file.path };
            this.currentProgress = p;
            onProgress(p);

            const content = await this.ctx.vault.readBinary(file.path);

            const result = await this.uploadConverted(tempEncryptedAdapter, file.path, content, file.mtime);

            // Collect samples for integrity verification (up to 5, distributed)
            if (verificationSamples.length < 5 && current % Math.ceil(total / 5) === 0) {
                verificationSamples.push({
                    path: file.path,
                    originalContent: content,
                    fileId: result.id,
                });
            }
        });

        await runParallel(tasks, concurrency);

        await this.ctx.log("[Migration] Verifying encryption integrity...", "info");
        for (const sample of verificationSamples) {
            try {
                const downloadedContent = await tempEncryptedAdapter.downloadFile(sample.fileId);

                const downloadedArray = new Uint8Array(downloadedContent);
                const originalArray = new Uint8Array(sample.originalContent);

                if (downloadedArray.length !== originalArray.length) {
                    throw new Error(
                        `Integrity check failed for ${sample.path}: Size mismatch ` +
                            `(original: ${originalArray.length}, downloaded: ${downloadedArray.length})`,
                    );
                }

                for (let i = 0; i < originalArray.length; i++) {
                    if (originalArray[i] !== downloadedArray[i]) {
                        throw new Error(
                            `Integrity check failed for ${sample.path}: Content mismatch at byte ${i}`,
                        );
                    }
                }

                await this.ctx.log(`[Migration] Verified integrity: ${sample.path}`, "debug");
            } catch (e) {
                await this.ctx.log(`[Migration] Integrity verification failed: ${String(e)}`, "error");
                throw new Error(
                    `Migration aborted: Encryption/decryption integrity check failed. ${String(e)}`,
                );
            }
        }
        await this.ctx.log("[Migration] All integrity checks passed", "info");
    }

    /**
     * Upload one file into the converted vault and record it in the index of the
     * converted vault (this.conv): the new (encrypted) cloud hash, so the first
     * sync after the conversion sees no change, and the plaintext hash for change
     * detection.
     */
    private async uploadConverted(
        tempEncryptedAdapter: CloudAdapter,
        path: string,
        content: ArrayBuffer,
        mtime: number,
        existingFileId?: string,
    ): Promise<{ id: string; hash?: string; size: number }> {
        const result = existingFileId
            ? await tempEncryptedAdapter.uploadFile(path, content, mtime, existingFileId)
            : await tempEncryptedAdapter.uploadFile(path, content, mtime);
        const plainHash = await hashContent(content);
        this.recordUpload(path, plainHash, result.hash);
        const entry = this.conv[path] || this.ctx.localIndex[path] || { path, size: content.byteLength, mtime };
        this.conv[path] = {
            ...entry,
            hash: result.hash,
            plainHash,
            ancestorHash: result.hash, // Current version is now remote version
            size: result.size,
            mtime,
            fileId: result.id,
        };
        return result;
    }

    private recordUpload(path: string, plainHash: string, hash: string | undefined): void {
        if (!hash) return;
        (this.uploaded[path] ??= {})[plainHash.toLowerCase()] = hash.toLowerCase();
    }

    /** In the vault, but left out of sync on this device by its own settings */
    private leftOutHereOnly(path: string): boolean {
        return !isManagedSeparately(path) && !isAlwaysForbiddenOnRemote(path);
    }

    /** Convert a file this device does not hold: cloud to cloud, nothing is written here */
    private async carryOver(
        target: CloudAdapter,
        path: string,
        content: ArrayBuffer,
        mtime: number,
        existingFileId?: string,
    ): Promise<LocalFileIndex[string]> {
        const result = existingFileId
            ? await target.uploadFile(path, content, mtime, existingFileId)
            : await target.uploadFile(path, content, mtime);
        return {
            fileId: result.id,
            hash: result.hash,
            plainHash: await hashContent(content),
            ancestorHash: result.hash,
            size: result.size,
            mtime,
        } as LocalFileIndex[string];
    }

    /** Plaintext hash of the local file, or null when there is none */
    private async localHash(path: string): Promise<string | null> {
        if (!(await this.ctx.vault.exists(path))) return null;
        return hashContent(await this.ctx.vault.readBinary(path));
    }

    /**
     * Bring in what other devices pushed to the vault that this device has not:
     * edits and deletions made before the conversion and not pulled yet, and
     * everything other devices pushed while it ran (devices that started a sync
     * before the migration lock existed, or run an older version that ignores
     * it). All of it sits in the old folder, which is not synced after the swap.
     *
     * A file this device had not touched takes the other device's version (or is
     * deleted with it), here and in the converted vault. When this device changed
     * it too, the other device's version is kept as a conflict copy next to it,
     * and a deletion gives way to the edit made here.
     */
    private async catchUpOtherDevices(tempEncryptedAdapter: CloudAdapter): Promise<void> {
        this.scan = {};
        this.scanBase = {};
        this.scanIds = {};
        const old = this.oldReader();
        // A rebuild: nothing of the old folder can be read. Each other device
        // sends what it holds and the new vault lacks once it has followed.
        if (!old) return;
        const remoteFiles = await old.listFiles();
        const seen = new Set<string>();
        for (const f of remoteFiles) {
            if (f.kind !== "file" || f.path === MIGRATION_LOCK_FILENAME) continue;
            if (shouldIgnore(this.ctx, f.path)) {
                if (!this.leftOutHereOnly(f.path)) continue;
                // Nothing of it is here: without this, the vault would lose it with
                // the old folder unless a device that holds it sends it again
                seen.add(f.path);
                this.scan[f.path] = f.hash ?? "";
                this.scanIds[f.path] = f.id;
                const content = await old.downloadFile(f.id);
                this.carried[f.path] = await this.carryOver(tempEncryptedAdapter, f.path, content, f.mtime);
                this.scanBase[f.path] = this.carried[f.path].plainHash as string;
                this.recordUpload(f.path, this.scanBase[f.path], this.carried[f.path].hash);
                continue;
            }
            seen.add(f.path);
            this.scan[f.path] = f.hash ?? "";
            this.scanIds[f.path] = f.id;
            const synced = this.syncedHashes.get(f.path);
            const syncedPlain = this.syncedPlainHashes.get(f.path);
            if (f.hash && synced && f.hash === synced) {
                if (syncedPlain !== undefined) this.scanBase[f.path] = syncedPlain;
                continue;
            }

            const content = await old.downloadFile(f.id);
            const remotePlain = await hashContent(content);
            this.scanBase[f.path] = remotePlain;
            const converted = this.conv[f.path];
            if (converted?.plainHash === remotePlain) continue; // same content as converted

            const localNow = await this.localHash(f.path);
            if (localNow === remotePlain) continue;
            let untouched = localNow === null ? !converted : this.untouchedSinceStart(f.path, localNow);

            if (untouched) {
                // Check again right before replacing it: the note may have been
                // saved here while the checks above were waiting on the disk
                await ensureLocalFolder(this.ctx, f.path);
                if ((await this.localHash(f.path)) !== localNow) untouched = false;
            }
            let target = f.path;
            let existingFileId: string | undefined = converted?.fileId;
            if (!untouched) {
                target = await freeConflictCopyPath((p) => this.ctx.vault.exists(p), f.path);
                existingFileId = undefined;
                await ensureLocalFolder(this.ctx, target);
            }
            await this.ctx.vault.writeBinary(target, content);
            await this.uploadConverted(tempEncryptedAdapter, target, content, Date.now(), existingFileId);
            await this.ctx.log(
                untouched
                    ? `[Migration] Took another device's version of ${f.path}.`
                    : `[Migration] ${f.path} was changed here and on another device: kept theirs as ${target}.`,
                "info",
            );
        }

        // Deleted on another device: synced here, gone from the old folder
        for (const path of this.syncedHashes.keys()) {
            if (seen.has(path) || path === MIGRATION_LOCK_FILENAME || shouldIgnore(this.ctx, path)) continue;
            const converted = this.conv[path];
            const localNow = await this.localHash(path);
            if (localNow !== null) {
                if (!this.untouchedSinceStart(path, localNow)) continue; // the edit here wins
                if ((await this.localHash(path)) !== localNow) continue;
                await this.removeLocal(path);
            }
            if (converted?.fileId) {
                await remoteDeletionOf(this.ctx).remove(
                    tempEncryptedAdapter,
                    { id: converted.fileId, path, kind: "file" },
                    "maintenance",
                );
            }
            delete this.conv[path];
            await this.ctx.log(`[Migration] ${path} was deleted on another device: deleted it here too.`, "info");
        }
    }

    /**
     * Delete a local file: to the system trash when it is a vault file, directly
     * when only the adapter sees it (files under the config folder)
     */
    private async removeLocal(path: string): Promise<void> {
        const file = this.ctx.vault.getAbstractFileByPath(path);
        if (file) await this.ctx.vault.trashFile(file, true);
        else await this.ctx.vault.remove(path);
    }

    /**
     * The local file and its converted copy are both still the version this
     * device last synced: an edit made after the conversion started, but before
     * the file was read, is in the converted copy and must win.
     */
    private untouchedSinceStart(path: string, localNow: string): boolean {
        const syncedPlain = this.syncedPlainHashes.get(path);
        return (
            !this.dirtyAtStart.has(path) &&
            syncedPlain !== undefined &&
            this.conv[path]?.plainHash === syncedPlain &&
            localNow === syncedPlain
        );
    }

    private get cleanupRecordPath(): string {
        return `${this.ctx.pluginDir}/data/local/migration-backup.json`;
    }

    private async loadPendingCleanup(): Promise<PendingBackupCleanup | null> {
        if (this.pendingCleanup === undefined) {
            try {
                this.pendingCleanup = (await this.ctx.vault.exists(this.cleanupRecordPath))
                    ? (JSON.parse(await this.ctx.vault.read(this.cleanupRecordPath)) as PendingBackupCleanup)
                    : null;
            } catch {
                this.pendingCleanup = null;
            }
        }
        return this.pendingCleanup;
    }

    private async savePendingCleanup(rec: PendingBackupCleanup | null): Promise<void> {
        this.pendingCleanup = rec;
        if (rec) {
            await ensureLocalFolder(this.ctx, this.cleanupRecordPath);
            await this.ctx.vault.write(this.cleanupRecordPath, JSON.stringify(rec));
        } else if (await this.ctx.vault.exists(this.cleanupRecordPath)) {
            await this.ctx.vault.remove(this.cleanupRecordPath);
        }
    }

    /**
     * The app stopped while this device was swapping the folders. The record of
     * the old folder is written right before the swap, so it tells how far the
     * swap got; called before the first sync after a start, before anything
     * looks the vault folder up (a vault folder that is missing would be made
     * anew, empty).
     * - nothing renamed yet: the run is given up (temporary folder and lock go)
     * - the old folder renamed away, the new one not yet in place: the swap is
     *   completed (everything was uploaded before it began)
     * - both renamed: nothing to do. This device's indexes still describe the
     *   old folder, and its next sync follows the conversion like any device.
     */
    async recoverInterruptedSwap(): Promise<void> {
        if (this.swapChecked || this.isMigrating) return;
        const rec = await this.loadPendingCleanup();
        if (!rec) {
            this.swapChecked = true;
            return;
        }
        const vaultName = this.baseAdapter.vaultName;
        const appRootId = await this.baseAdapter.getAppRootId();
        const primaryId = await this.lockService.getFolderId(vaultName, appRootId);
        if (primaryId === rec.backupId) {
            await this.ctx.log("[Migration] The conversion stopped before the folders were swapped: giving it up.", "warn");
            await this.savePendingCleanup(null);
            await this.cancelMigration();
        } else if (!primaryId) {
            const backupId = await this.lockService.getFolderId(rec.backupName, appRootId);
            const tempId = await this.lockService.getFolderId(this.tempName, appRootId);
            if (backupId === rec.backupId && tempId) {
                await this.lockService.renameFolder(tempId, vaultName);
                await this.ctx.log("[Migration] Completed the folder swap an earlier run had begun.", "warn");
            } else if (backupId === rec.backupId) {
                await this.lockService.renameFolder(backupId, vaultName);
                await this.savePendingCleanup(null);
                await this.ctx.log("[Migration] Restored the vault folder an earlier run had renamed.", "warn");
            }
            this.baseAdapter.reset();
        }
        this.swapChecked = true;
    }

    /**
     * After a conversion whose old folder was kept (something arrived in it
     * after the catch-up read it, or the deletion failed): bring in what other
     * devices pushed into the old folder after the catch-up read it, then delete
     * the old folder. Called before a sync; the files it changes here are marked
     * so that this sync takes them to the converted vault (merging with whatever
     * reached it meanwhile, as for any local edit).
     */
    async finishBackupCleanup(): Promise<void> {
        if (this.cleanupRunning || this.isMigrating || this.ctx.syncState !== "IDLE") return;
        const rec = await this.loadPendingCleanup();
        if (!rec) return;
        this.cleanupRunning = true;
        try {
            const appRootId = await this.baseAdapter.getAppRootId();
            const folderId = await this.lockService.getFolderId(rec.backupName, appRootId);
            if (rec.unreadable) {
                // A rebuild whose app stopped after the swap: nothing in it can be read
                if (folderId === rec.backupId) await this.discardUnreadable(folderId, rec.backupName);
                await this.savePendingCleanup(null);
                return;
            }
            if (folderId !== rec.backupId) {
                // Deleted already (the trash is what may be left to do), or removed
                // or replaced by hand: nothing left to bring in
                await this.afterOldFolderGone();
                return;
            }
            const stored = this.baseAdapter.cloneWithNewVaultName(rec.backupName);
            if (stored.initialize) await stored.initialize();
            const backup = this.readerOfOld(stored, rec);
            if (!backup) {
                // The add-on was stopped and the key is gone since (the app restarted):
                // the late versions cannot be read. Their devices keep them as copies
                // when they follow (the conversion is not marked as cleaned).
                await this.ctx.log("[Migration] The old folder cannot be read any more (the key is gone): deleted without taking late versions.", "warn");
                await remoteDeletionOf(this.ctx).remove(this.baseAdapter, { id: rec.backupId, path: rec.backupName, kind: "folder" }, "maintenance");
                await this.afterOldFolderGone();
                await this.ctx.notify("noticeBackupDeleted");
                return;
            }
            const files = await backup.listFiles();
            const scannedAt = new Map(Object.entries(rec.ids ?? {}).map(([p, id]) => [id, p]));
            const movedTo = new Map(files.filter((f) => f.kind === "file").map((f) => [f.id, f.path]));
            // What was deleted in the converted vault since the swap, as of now: a
            // late version its own device has carried over meanwhile may be among it
            await refreshDeletionMarks(this.ctx);
            const seen = new Set<string>();
            for (const f of files) {
                if (f.kind !== "file" || f.path === MIGRATION_LOCK_FILENAME) continue;
                if (shouldIgnore(this.ctx, f.path)) {
                    seen.add(f.path);
                    if (this.leftOutHereOnly(f.path) && !(f.hash && rec.scan[f.path] === f.hash)) {
                        await this.carryLateLeftOut(backup, f, rec);
                        await this.savePendingCleanup(rec);
                    }
                    continue;
                }
                seen.add(f.path);
                if (f.hash && rec.scan[f.path] === f.hash) continue;
                // Renamed late, content as converted: the rename is completed below
                // (the content is in the vault under the old name)
                const was = scannedAt.get(f.id);
                if (was !== undefined && was !== f.path && f.hash && rec.scan[was] === f.hash) continue;
                const content = await backup.downloadFile(f.id);
                const remotePlain = await hashContent(content);
                const localNow = await this.localHash(f.path);
                if (localNow === remotePlain) continue;
                if (deletedVersionKnown(this.ctx, f.path, remotePlain)) {
                    await this.ctx.log(
                        `[Migration] ${f.path} in the old folder is a version deleted in the vault since: not taken.`,
                        "info",
                    );
                    continue;
                }
                const base = rec.base[f.path];
                let untouched = base === undefined ? localNow === null : localNow === base;
                if (untouched) {
                    // Check again right before replacing it: the note may have been
                    // saved here while the checks above were waiting on the disk
                    await ensureLocalFolder(this.ctx, f.path);
                    if ((await this.localHash(f.path)) !== localNow) untouched = false;
                }
                const target = untouched
                    ? f.path
                    : await freeConflictCopyPath((p) => this.ctx.vault.exists(p), f.path);
                if (!untouched) await ensureLocalFolder(this.ctx, target);
                await this.ctx.vault.writeBinary(target, content);
                this.ctx.dirtyPaths.set(target, Date.now());
                // An untouched note goes up with this sync. A conflict copy stays on
                // this device: the device that pushed the late version keeps its own
                // as a copy too when it follows (as for a skipped one)
                if (untouched) rec.taken = { ...rec.taken, [target]: remotePlain };
                else if (f.hash) rec.skipped = { ...rec.skipped, [f.path]: f.hash };
                // Taken: a retry after a later failure must not take it again
                rec.scan[f.path] = f.hash ?? "";
                if (untouched) rec.base[f.path] = remotePlain;
                await this.savePendingCleanup(rec);
                await this.ctx.log(
                    untouched
                        ? `[Migration] Took another device's late version of ${f.path} from the old folder.`
                        : `[Migration] ${f.path} was changed here and late on another device: kept theirs as ${target}.`,
                    "info",
                );
            }
            for (const path of Object.keys(rec.scan)) {
                if (seen.has(path)) continue;
                if (shouldIgnore(this.ctx, path)) {
                    if (this.leftOutHereOnly(path)) {
                        await this.deleteLateLeftOut(path, rec, movedTo);
                        delete rec.scan[path];
                        await this.savePendingCleanup(rec);
                    }
                    // (left out of sync since the conversion, scope changed: not a deletion)
                    continue;
                }
                const localNow = await this.localHash(path);
                if (localNow === null || localNow !== rec.base[path]) continue; // the edit here wins
                // A deletion made before the swap is carried out on the file the
                // conversion made, and on nothing that took its place since
                const conv = rec.converted?.[path];
                if (!conv) continue;
                const cur = await this.ctx.adapter.getFileMetadataById(conv.id, path);
                if (!cur || cur.path !== path || cur.hash?.toLowerCase() !== conv.hash.toLowerCase()) continue;
                // Renamed late: only once the note is in the vault under its new name
                const oldId = rec.ids?.[path];
                const newPath = oldId ? movedTo.get(oldId) : undefined;
                if (newPath !== undefined && !(await this.ctx.adapter.getFileMetadata(newPath))) continue;
                if ((await this.localHash(path)) !== localNow) continue;
                await this.removeLocal(path);
                markDeleted(this.ctx, path);
                delete rec.scan[path];
                await this.savePendingCleanup(rec);
                await this.ctx.log(`[Migration] ${path} was deleted late on another device: deleted it here too.`, "info");
            }
            // Everything pushed into the old folder late is here now, and on the cloud
            // once the sync has sent what was taken: only then the devices that follow
            // need not look into the old folder any more (and it is about to go)
            const unsent = await this.takenNotSent(rec);
            this.cleanupWaitsForSync = unsent.length > 0;
            if (unsent.length > 0) {
                await this.savePendingCleanup(rec);
                await this.ctx.log(
                    `[Migration] ${unsent.length} late version(s) taken from the old folder are not on the cloud yet: the old folder is kept until they are.`,
                    "info",
                );
                return;
            }
            await this.markConversionCleaned(rec.skipped);
            await remoteDeletionOf(this.ctx).remove(
                this.baseAdapter,
                { id: rec.backupId, path: rec.backupName, kind: "folder" },
                "maintenance",
            );
            await this.ctx.log(`[Migration] Deleted backup folder: ${rec.backupName}`, "info");
            await this.afterOldFolderGone();
            await this.ctx.notify("noticeBackupDeleted");
        } catch (e) {
            await this.ctx.log(`[Migration] Backup folder cleanup failed (retried later): ${String(e)}`, "warn");
        } finally {
            this.cleanupRunning = false;
        }
    }

    /** The kept old folder as its files read, or null when that needs a key no longer held */
    private readerOfOld(stored: CloudAdapter, rec: PendingBackupCleanup): CloudAdapter | null {
        if (!rec.oldUsesAddon) return stored;
        const engine = this.ctx.cryptoEngine;
        return engine?.isUnlocked() ? new EncryptedAdapter(stored, engine, 0) : null;
    }

    /**
     * A file this device leaves out, pushed into the old folder late: taken over
     * from cloud to cloud. It replaces what the conversion made of it when the
     * vault still holds exactly that, and takes the name again when the vault
     * holds nothing under it (the late edit outweighs a deletion, as for any
     * note). Otherwise the vault moved on meanwhile, and the two versions are
     * concurrent: conflict copies stay on the device that holds the note, so the
     * late version is recorded as skipped, and the device that pushed it keeps
     * it as a copy when it follows.
     */
    private async carryLateLeftOut(
        backup: CloudAdapter,
        f: { id: string; path: string; mtime: number; hash?: string },
        rec: PendingBackupCleanup,
    ): Promise<void> {
        const content = await backup.downloadFile(f.id);
        const plain = await hashContent(content);
        if (deletedVersionKnown(this.ctx, f.path, plain)) return;
        const conv = rec.converted?.[f.path];
        const cur = conv ? await this.ctx.adapter.getFileMetadataById(conv.id, f.path) : null;
        const untouched = !!conv && !!cur && cur.path === f.path && cur.hash?.toLowerCase() === conv.hash.toLowerCase();
        if (!untouched && (await this.ctx.adapter.getFileMetadata(f.path))) {
            if (this.ctx.index[f.path]?.plainHash === plain || !f.hash) return; // the vault holds this very version
            rec.skipped = { ...rec.skipped, [f.path]: f.hash };
            await this.ctx.log(
                `[Migration] ${f.path} (left out on this device) changed in the vault and late on another device: that device keeps its version as a copy.`,
                "info",
            );
            return;
        }
        // (this device's own index never lists a file it leaves out: the shared
        // index is told through the list kept for that)
        const entry = await this.carryOver(this.ctx.adapter, f.path, content, f.mtime, untouched ? conv!.id : undefined);
        this.ctx.index[f.path] = entry;
        relistForOthersAdd(this.ctx, f.path, entry);
        markIndexUploadOwed(this.ctx);
        await this.ctx.log(`[Migration] Brought ${f.path} (left out on this device) over from the old folder.`, "info");
    }

    /**
     * A file this device leaves out, deleted (or renamed) in the old folder after
     * the conversion read it: deleted in the vault too, when the vault still
     * holds exactly what the conversion made of it. Nothing of it is here.
     */
    private async deleteLateLeftOut(path: string, rec: PendingBackupCleanup, movedTo: Map<string, string>): Promise<void> {
        const conv = rec.converted?.[path];
        if (!conv) return;
        const cur = await this.ctx.adapter.getFileMetadataById(conv.id, path);
        if (!cur || cur.path !== path || cur.hash?.toLowerCase() !== conv.hash.toLowerCase()) return;
        // Renamed late: only once the file is in the vault under its new name
        const oldId = rec.ids?.[path];
        const newPath = oldId ? movedTo.get(oldId) : undefined;
        if (newPath !== undefined && !(await this.ctx.adapter.getFileMetadata(newPath))) return;
        await remoteDeletionOf(this.ctx).remove(this.ctx.adapter, { id: conv.id, path, kind: "file" }, "user-file");
        delete this.ctx.index[path];
        markIndexUploadOwed(this.ctx);
        await this.ctx.log(`[Migration] ${path} (left out on this device) was deleted late on another device: deleted it in the vault too.`, "info");
    }

    /**
     * The versions the cleanup took that the converted vault on the cloud does not
     * hold yet. One changed or deleted here since counts as sent once the sync has
     * taken that change up (the note is no longer waiting to be sent).
     */
    private async takenNotSent(rec: PendingBackupCleanup): Promise<string[]> {
        const unsent: string[] = [];
        for (const [path, plain] of Object.entries(rec.taken ?? {})) {
            const e = this.ctx.index[path];
            const onCloud = e ? (e.plainHash ?? e.hash)?.toLowerCase() : undefined;
            if (onCloud === plain.toLowerCase()) continue;
            const here = await this.localHash(path);
            if (here !== plain && !this.ctx.dirtyPaths.has(path) && (here === null ? !e : onCloud === here)) continue;
            unsent.push(path);
        }
        return unsent;
    }

    private async markConversionCleaned(skipped?: Record<string, string>): Promise<void> {
        const path = `${this.ctx.pluginDir}/${REMOTE_FILES.conversionBase}`;
        const meta = await this.ctx.adapter.getFileMetadata(path);
        if (!meta) return;
        const base = parseConversionBase(new TextDecoder().decode(await this.ctx.adapter.downloadFile(meta.id)));
        if (base.cleaned) return;
        await this.ctx.adapter.uploadFile(
            path,
            new TextEncoder().encode(JSON.stringify({ ...base, cleaned: true, ...(skipped ? { skipped } : {}) })).buffer,
            Date.now(),
            meta.id,
        );
    }

    /**
     * Finalize: Rename folders and upload vault-lock.vault.
     * Implements atomic folder swap with recovery capabilities.
     */
    async finalizeMigration(tempEncryptedAdapter: CloudAdapter): Promise<void> {
        if (!this.running) {
            throw new Error("Missing lock data. Start migration correctly first.");
        }
        const lockBlob = this.pendingLockBlob;
        const rebuild = this.kind === "rebuild-addon" || this.kind === "rebuild-plain";

        const vaultName = this.baseAdapter.vaultName;
        const tempName = this.tempName;

        const appRootId = await this.baseAdapter.getAppRootId();

        const originalId = await this.lockService.getFolderId(vaultName, appRootId);
        const tempId = await this.lockService.getFolderId(tempName, appRootId);

        if (!tempId) throw new Error("Temporary encrypted folder not found.");
        await this.assertStillTheConverter(originalId);

        // Last, so that it also covers what other devices pushed during the upload
        await this.catchUpOtherDevices(tempEncryptedAdapter);

        await this.ctx.log(
            `[Migration] Finalizing swap. Original: ${originalId}, Temp: ${tempId}`,
            "info",
        );

        // 3. Upload vault-lock.vault AND remote-index.json to the TEMP folder BEFORE swapping
        // This ensures the new vault is valid as soon as it takes the primary name.
        const tempBaseAdapter = tempEncryptedAdapter.getBaseAdapter?.() ?? tempEncryptedAdapter;
        const promotedLockId = lockBlob ? await this.lockService.uploadLockFileToAdapter(tempBaseAdapter, lockBlob) : null;

        // Also save the current index state (as encrypted) to the temp folder
        const indexContent = new TextEncoder().encode(
            JSON.stringify({ index: { ...this.carried, ...this.conv } }),
        ).buffer;
        await tempEncryptedAdapter.uploadFile(this.ctx.pluginDataPath, indexContent, Date.now());
        // What the converted vault holds at the swap: a device that follows later
        // tells by it a note deleted here afterwards from one that never arrived
        const soleDevice = rebuild || (await this.isSoleDevice());
        const convBase = conversionBaseOf(
            { ...this.carried, ...this.conv },
            this.scan,
            this.scanIds,
            this.scanBase,
            soleDevice,
            this.uploaded,
        );
        if (rebuild) {
            // Nothing of the old folder was read: no record of it to compare with
            delete convBase.scan;
            delete convBase.ids;
            delete convBase.scanPlain;
        }
        await tempEncryptedAdapter.uploadFile(
            `${this.ctx.pluginDir}/${REMOTE_FILES.conversionBase}`,
            new TextEncoder().encode(JSON.stringify(convBase)).buffer,
            Date.now(),
        );

        let backupKept = false;

        // Atomic folder swap with recovery
        const backupName = `${vaultName}-Backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;

        // On disk before the swap: an app that dies right after it still knows of
        // the old folder at its next start
        if (originalId && rebuild) {
            try {
                await this.savePendingCleanup({ backupName, backupId: originalId, scan: {}, base: {}, unreadable: true });
            } catch (e) {
                await this.ctx.log(`[Migration] Could not record the old folder before the swap: ${String(e)}`, "warn");
            }
        } else if (originalId) {
            try {
                await this.savePendingCleanup({
                    backupName,
                    backupId: originalId,
                    scan: this.scan,
                    base: this.scanBase,
                    ids: this.scanIds,
                    ...(this.kind === "decrypt" ? { oldUsesAddon: true } : {}),
                    converted: Object.fromEntries(
                        Object.entries({ ...this.carried, ...this.conv })
                            .filter(([, e]) => e.fileId && e.hash)
                            .map(([p, e]) => [p, { id: e.fileId as string, hash: e.hash as string }]),
                    ),
                });
            } catch (e) {
                await this.ctx.log(`[Migration] Could not record the backup folder for cleanup: ${String(e)}`, "warn");
            }
        }

        // The last look before the point of no return: the catch-up above can take
        // long, and another device may have converted the vault meanwhile
        try {
            await this.assertStillTheConverter(originalId);
        } catch (e) {
            await this.savePendingCleanup(null).catch(() => {});
            throw e;
        }

        try {
            if (originalId) {
                await this.lockService.renameFolder(originalId, backupName);
                await this.ctx.log(`[Migration] Renamed original to ${backupName}`, "info");
            }

            // Critical step — failure triggers recovery below
            await this.lockService.renameFolder(tempId, vaultName);
            this.lockService.folderPromoted(promotedLockId);
            await this.ctx.log(`[Migration] Renamed temp to ${vaultName}`, "info");
        } catch (error) {
            await this.ctx.log(
                `[Migration] Folder swap failed: ${String(error)}. Attempting recovery...`,
                "error",
            );

            await this.savePendingCleanup(null).catch(() => {});
            const currentPrimaryId = await this.lockService.getFolderId(vaultName, appRootId);
            const backupId = await this.lockService.getFolderId(backupName, appRootId);

            if (!currentPrimaryId && backupId && originalId) {
                try {
                    await this.lockService.renameFolder(backupId, vaultName);
                    await this.ctx.log(
                        "[Migration] Recovery successful - restored original vault",
                        "info",
                    );
                } catch (recoveryError) {
                    await this.ctx.log(`[Migration] Recovery failed: ${String(recoveryError)}`, "error");
                }
            }
            throw error; // Re-throw to signal migration failure
        }

        // The old folder holds the whole vault unencrypted: it is deleted at once.
        // Only when another device pushed into it after the catch-up read it (a
        // sync it started before the migration lock existed), it stays until the
        // next sync here has brought that in (finishBackupCleanup). A push that
        // arrives after the deletion fails, and its device sends it again once it
        // has followed; one that lands right before it stays on its device as a
        // copy (see rebaseOntoVaultFolder).
        if (originalId && rebuild) {
            // Nothing in it can be opened: to the cloud's trash (the cloud deletes it
            // after a while; a recovery code found later still opens it there), with
            // the copies the plugin's trash kept of its files
            await this.discardUnreadable(originalId, backupName);
            await this.savePendingCleanup(null).catch(() => {});
        } else if (originalId) {
            let deleted = false;
            if (soleDevice || (await this.oldFolderUnchanged(backupName))) {
                try {
                    await remoteDeletionOf(this.ctx).remove(
                        this.baseAdapter,
                        { id: originalId, path: backupName, kind: "folder" },
                        "maintenance",
                    );
                    deleted = true;
                    await this.ctx.log(`[Migration] Deleted backup folder: ${backupName}`, "info");
                } catch (e) {
                    await this.ctx.log(
                        `[Migration] Backup folder could not be deleted now (retried at the next sync): ${String(e)}`,
                        "warn",
                    );
                }
            }
            if (deleted) await this.afterOldFolderGone();
            else backupKept = true;
        }

        // The device's indexes describe the converted vault from here on
        this.ctx.localIndex = structuredClone(this.conv);
        this.ctx.index = structuredClone({ ...this.carried, ...this.conv });
        this.conv = {};
        this.carried = {};
        this.uploaded = {};

        // 6. Reset adapter caches to force re-discovery of the new vaultRootId
        // This is CRITICAL to prevent syncing into the Backup folder (which has the old ID)
        this.baseAdapter.reset();
        restoreKnownVaultRoot(this.ctx, tempId);
        forgetDeletionMarks(this.ctx);

        await saveLocalIndex(this.ctx);
        await saveIndex(this.ctx);

        // What the vault is now decides how this device reads it
        this.ctx.settings.e2eeEnabled = this.targetUsesAddon;
        if (!this.targetUsesAddon) await this.lockService.clearCopy();
        await this.ctx.onSaveSettings?.();

        // (the lock itself stays in the old folder, which is the backup now)
        this.ownLockIds = [];
        this.running = false;
        this.swapChecked = true;
        this.ctx.startPageToken = null; // Force fresh token acquisition
        this.pendingLockBlob = null;
        this.ctx.syncState = "IDLE";
        this.isMigrating = false;
        this.currentProgress = null;
        // Otherwise the folder left on the cloud looks like a failed deletion
        if (backupKept) await this.ctx.notify("noticeBackupKept");
    }

    /**
     * A rebuild: the old folder and the copies the plugin's trash holds of its
     * files cannot be opened. Both go to the cloud's own trash (deleted when it
     * has none). A failure leaves them where they are: nothing reads them.
     */
    private async discardUnreadable(folderId: string, name: string): Promise<void> {
        const drop = async (id: string, what: string) => {
            try {
                if (this.baseAdapter.trashItem) await this.baseAdapter.trashItem(id);
                else await remoteDeletionOf(this.ctx).remove(this.baseAdapter, { id, path: what, kind: "folder" }, "maintenance");
                await this.ctx.log(`[Migration] Moved ${what} to the cloud's trash.`, "info");
            } catch (e) {
                await this.ctx.log(`[Migration] ${what} could not be moved to the cloud's trash: ${String(e)}`, "warn");
            }
        };
        await drop(folderId, name);
        const trash = trashAdapterOf(this.baseAdapter);
        if (!trash) return;
        try {
            const appRootId = await this.baseAdapter.getAppRootId();
            const trashId = await this.lockService.getFolderId(trash.vaultName, appRootId);
            if (trashId) await drop(trashId, trash.vaultName);
        } catch (e) {
            await this.ctx.log(`[Migration] The trash folder could not be looked up: ${String(e)}`, "warn");
        }
        trash.reset?.();
    }

    /**
     * The old folder is gone: the copies the trash holds from before the
     * conversion are converted too, and the record of the old folder goes once
     * that is done. Kept (trashPending) for the next sync otherwise.
     */
    private async afterOldFolderGone(): Promise<void> {
        if (await this.convertTrash()) {
            await this.savePendingCleanup(null).catch(() => {});
            return;
        }
        const rec = await this.loadPendingCleanup();
        if (rec && !rec.trashPending) await this.savePendingCleanup({ ...rec, trashPending: true }).catch(() => {});
    }

    /**
     * The cloud trash keeps copies of the files deleted before the conversion as
     * they were stored then (see remote-trash): not converted, and a restore
     * would put them into the converted vault so. Each such copy is replaced by a
     * converted one, made as a new file: an upload over the old file would keep
     * its earlier content in the cloud's revision history. A copy that reads as
     * converted already is left alone, so this can run again after a failure.
     * Runs once the old folder is gone: no copy of it can reach the trash after
     * that. Returns false when a copy could not be converted.
     */
    private async convertTrash(): Promise<boolean> {
        const trash = trashAdapterOf(this.baseAdapter);
        if (!trash) return true;
        let files;
        try {
            files = (await trash.listFiles()).filter((f) => f.kind === "file");
        } catch (e) {
            await this.ctx.log(`[Migration] The trash could not be listed: ${String(e)}`, "warn");
            return false;
        }
        const rec = await this.loadPendingCleanup();
        // Into the add-on's form (a conversion), or out of it (the add-on stopped)
        const toAddon = !rec?.oldUsesAddon;
        const engine = this.ctx.cryptoEngine;
        if (!engine?.isUnlocked()) {
            if (files.length === 0) return true;
            if (toAddon) return false; // (cannot happen: a conversion keeps the key)
            // The add-on was stopped and the key is gone since: the copies cannot be
            // read, and a restore must never put them into the vault as notes
            const appRootId = await this.baseAdapter.getAppRootId();
            const trashId = await this.lockService.getFolderId(trash.vaultName, appRootId);
            if (trashId) {
                if (this.baseAdapter.trashItem) await this.baseAdapter.trashItem(trashId);
                else await remoteDeletionOf(this.ctx).remove(this.baseAdapter, { id: trashId, path: trash.vaultName, kind: "folder" }, "maintenance");
                trash.reset();
                await this.ctx.log("[Migration] The trash's copies from before the add-on was stopped cannot be read any more: moved to the cloud's trash.", "warn");
            }
            return true;
        }
        const sealed = new EncryptedAdapter(trash, engine, 0);
        const read = toAddon ? trash : sealed;
        const write = toAddon ? sealed : trash;
        /** The copy is in the vault's form already (a retry after a failure) */
        const inTargetForm = async (id: string): Promise<boolean> => {
            try {
                await sealed.downloadFile(id);
                return toAddon;
            } catch (e) {
                if (!(e instanceof DecryptionError)) throw e;
                return !toAddon;
            }
        };
        let ok = true;
        let count = 0;
        // (A retry after a failed deletion finds the converted copy made before:
        // the old file is only deleted, not converted once more)
        const done = { ...(rec?.trashDone ?? {}) };
        const present = new Set(files.map((f) => f.id));
        const made = new Set(Object.values(done));
        for (const f of files) {
            if (made.has(f.id)) continue; // a copy this run made
            try {
                if (!done[f.id] || !present.has(done[f.id])) {
                    if (await inTargetForm(f.id)) continue;
                    const content = await read.downloadFile(f.id);
                    const copy = await write.uploadFile(f.path, content, f.mtime, undefined, { createOnly: true });
                    done[f.id] = copy.id;
                    await this.noteTrashDone(done);
                }
                // (Restored from the trash meanwhile: the file is no longer the
                // trash's to delete. The converted copy stays in the trash.)
                if (!(await trash.getFileMetadataById(f.id, f.path))) {
                    delete done[f.id];
                    await this.ctx.log(`[Migration] ${f.path} left the trash while it was converted; left as it is.`, "warn");
                    continue;
                }
                await remoteDeletionOf(this.ctx).remove(trash, { id: f.id, path: f.path, kind: "file" }, "maintenance");
                delete done[f.id];
                count++;
            } catch (e) {
                ok = false;
                await this.ctx.log(`[Migration] ${f.path} in the trash could not be converted (retried at the next sync): ${String(e)}`, "warn");
            }
        }
        if (count > 0) await this.ctx.log(`[Migration] Converted ${count} file(s) in the trash.`, "info");
        if (!ok) await this.noteTrashDone(done);
        return ok;
    }

    private async noteTrashDone(done: Record<string, string>): Promise<void> {
        const rec = await this.loadPendingCleanup();
        if (rec) await this.savePendingCleanup({ ...rec, trashPending: true, trashDone: { ...done } }).catch(() => {});
    }

    /**
     * The old folder holds exactly what the catch-up read: no file was added,
     * changed, renamed or deleted there since (files this device ignores
     * altogether are not looked at, as in the cleanup). False when it cannot
     * be listed.
     */
    private async oldFolderUnchanged(backupName: string): Promise<boolean> {
        try {
            const backup = this.baseAdapter.cloneWithNewVaultName(backupName);
            if (backup.initialize) await backup.initialize();
            const seen = new Set<string>();
            for (const f of await backup.listFiles()) {
                if (f.kind !== "file" || f.path === MIGRATION_LOCK_FILENAME) continue;
                if (shouldIgnore(this.ctx, f.path) && !this.leftOutHereOnly(f.path)) continue;
                if (!f.hash || this.scan[f.path] !== f.hash || this.scanIds[f.path] !== f.id) return false;
                seen.add(f.path);
            }
            return Object.keys(this.scan).every((p) => seen.has(p));
        } catch (e) {
            await this.ctx.log(`[Migration] The old folder could not be listed: ${String(e)}`, "warn");
            return false;
        }
    }

    /**
     * True when the device records on the cloud show no device but this one.
     * Every device writes its record before the first sync of a session sends
     * anything, and reads the migration lock after that (a new record starts
     * the sync over): a device that could still push into the old folder has a
     * record by now. A record that cannot be read, or a listing that fails,
     * counts as "others exist".
     */
    private async isSoleDevice(): Promise<boolean> {
        try {
            return await onlyThisDeviceRecorded({
                adapter: this.baseAdapter,
                vault: this.ctx.vault,
                pluginDir: this.ctx.pluginDir,
                deviceId: this.ctx.deviceId,
                log: this.ctx.log,
            });
        } catch (e) {
            await this.ctx.log(`[Migration] Device records could not be read: ${String(e)}`, "warn");
            return false;
        }
    }

    /**
     * Before the folders are swapped: this device is still the one that converts,
     * and the vault folder is the one it started with, not converted by another
     * device meanwhile. Otherwise the run is given up and this throws.
     */
    private async assertStillTheConverter(originalId: string | null): Promise<void> {
        let reason: string | null = null;
        if (originalId !== this.startRootId) reason = "the vault folder was replaced";
        // A vault-lock that was not there at the start: another device converted it
        else if (!this.lockAtStart && (await this.lockService.checkForLockFile())) {
            reason = "the vault was converted on another device";
        }
        else {
            const rival = await this.rivalConverter();
            if (rival) reason = `another device (${rival}) is migrating this vault`;
        }
        if (!reason) return;
        await this.ctx.log(`[Migration] Giving up: ${reason}.`, "warn");
        await this.abandon();
        throw new Error(`Migration stopped: ${reason}.`);
    }

    async cancelMigration(): Promise<void> {
        // Locks an earlier run of this device left behind (the app was closed)
        for (const lock of await this.lockService.listMigrationLocks()) {
            if (lock.deviceId === this.ctx.deviceId && !this.ownLockIds.includes(lock.id)) this.ownLockIds.push(lock.id);
        }
        await this.abandon();
    }

    async checkForInterruptedMigration(): Promise<boolean> {
        try {
            const vaultName = this.baseAdapter.vaultName;
            const tempName = this.tempName;
            const appRootId = await this.baseAdapter.getAppRootId();

            // Check for half-state: backup exists, temp exists, but primary missing
            const primaryId = await this.lockService.getFolderId(vaultName, appRootId);
            const tempId = await this.lockService.getFolderId(tempName, appRootId);

            const backupPattern = `${vaultName}-Backup-`;
            const allFolders = await this.baseAdapter.listFiles();
            const backupFolder = allFolders.find(
                (f) => f.kind === "folder" && f.path.startsWith(backupPattern),
            );

            if (!primaryId && backupFolder && tempId) {
                await this.ctx.log(
                    "[Migration] Detected incomplete migration - primary folder missing. Attempting auto-recovery...",
                    "warn",
                );
                try {
                    await this.lockService.renameFolder(tempId, vaultName);
                    await this.ctx.log(
                        "[Migration] Auto-recovery successful - completed migration",
                        "info",
                    );
                    return false; // Migration is now complete
                } catch (e) {
                    await this.ctx.log(`[Migration] Auto-recovery failed: ${String(e)}`, "error");
                    // Fall through to check temp folder existence
                }
            }

            return !!tempId;
        } catch {
            return false;
        }
    }
}
