import type { GoogleDriveHttpClient } from "./http-client";
import { CloudError } from "../cloud-error";

/** Subset of a Drive v3 file resource used here. */
interface DriveFile {
    id: string;
    name: string;
    parents?: string[];
    modifiedTime: string;
}

/** Drive v3 files.list response. */
interface DriveFileList {
    files?: DriveFile[];
}

/**
 * Manages Google Drive folder resolution, path caching, and root folder discovery.
 *
 * Extracted from GoogleDriveAdapter to separate path/folder concerns
 * from file CRUD operations.
 */
export class DrivePathResolver {
    appRootId: string | null = null;
    vaultRootId: string | null = null;

    private folderCache: Map<string, string> = new Map();
    private initPromise: Promise<string> | null = null;
    private resolveCache: Map<string, Promise<string>> = new Map();
    /**
     * Folder look-ups (and creations) under way, by folder path. Two uploads into a
     * new folder each looked it up, found nothing and created it: Drive then had two
     * folders of that name, and one of them stayed behind empty after a rename.
     */
    private folderSteps: Map<string, Promise<string>> = new Map();
    private idToPathCache: Map<string, string> = new Map();
    private resolvePathCache: Map<string, string> = new Map();
    private outsideFolderIds: Set<string> = new Set();
    private cloudRootFolder: string;

    private logger: ((msg: string, level?: string) => void) | null = null;

    constructor(
        private http: GoogleDriveHttpClient,
        public vaultName: string,
        cloudRootFolder: string,
    ) {
        this.cloudRootFolder = this.validateRootFolder(cloudRootFolder);
    }

    setLogger(logger: (msg: string, level?: string) => void) {
        this.logger = logger;
    }

    private async log(msg: string, level: string = "debug") {
        console.debug(`Vault Syncer: [${level.toUpperCase()}] ${msg}`);
        if (this.logger) this.logger(msg, level);
    }

    private validateRootFolder(folder: string | undefined): string {
        if (!folder || folder.trim() === "") return "ObsidianVaultSyncer";
        const sanitized = folder.trim();
        if (sanitized.startsWith("/") || sanitized.includes("\\") || sanitized.length > 255) {
            return "ObsidianVaultSyncer";
        }
        if (/[<>:"|?*]/.test(sanitized)) {
            return "ObsidianVaultSyncer";
        }
        return sanitized;
    }

    get rootFolder(): string {
        return this.cloudRootFolder;
    }

    async initialize(): Promise<void> {
        await this.ensureRootFolders();
    }

    /**
     * Asked right before a vault folder is created because none of its name
     * exists, with the folders that lie next to it. Throwing prevents the
     * creation (see VaultFolderSwapError).
     */
    beforeVaultRootCreate: ((siblings: { id: string; name: string; modifiedTime: number }[]) => Promise<void>) | null =
        null;

    private appRootPromise: Promise<string> | null = null;

    /** The app root alone: looking it up never creates a vault folder */
    async getAppRootId(): Promise<string> {
        if (this.appRootId) return this.appRootId;
        if (!this.appRootPromise) {
            this.appRootPromise = this.findOrCreateAppRoot().finally(() => {
                this.appRootPromise = null;
            });
        }
        return this.appRootPromise;
    }

    private async findOrCreateAppRoot(): Promise<string> {
        const query = `name = '${this.http.escapeQueryValue(
            this.cloudRootFolder,
        )}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const response = await this.http.fetchWithAuth(
            `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name,parents)`,
        );
        const data = (await response.json()) as DriveFileList;
        // A reset or another lookup may have finished meanwhile
        if (this.appRootId) return this.appRootId;
        if (data.files && data.files.length > 0) {
            this.appRootId = data.files[0].id;
            await this.log(`Found app root(s): ${data.files.length}. Using: ${this.appRootId}`, "system");
        } else {
            this.appRootId = await this.createFolder(this.cloudRootFolder);
            await this.log(`Created fresh app root: ${this.appRootId}`, "system");
        }
        if (!this.appRootId) throw new Error("Failed to resolve App Root ID");
        return this.appRootId;
    }

    private async foldersInAppRoot(): Promise<{ id: string; name: string; modifiedTime: number }[]> {
        const query = `'${this.appRootId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const response = await this.http.fetchWithAuth(
            `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name,modifiedTime)&pageSize=1000`,
        );
        const data = (await response.json()) as DriveFileList;
        return (data.files ?? []).map((f) => ({ id: f.id, name: f.name, modifiedTime: Date.parse(f.modifiedTime) }));
    }

    reset(): void {
        this.appRootId = null;
        this.vaultRootId = null;
        this.initPromise = null;
        this.folderCache.clear();
        this.resolveCache.clear();
        this.idToPathCache.clear();
        this.resolvePathCache.clear();
        this.outsideFolderIds.clear();
    }

    updateConfig(vaultName?: string, cloudRootFolder?: string): void {
        const newRoot = this.validateRootFolder(cloudRootFolder);
        if (vaultName && vaultName !== this.vaultName) {
            this.vaultName = vaultName;
            this.appRootId = null;
            this.vaultRootId = null;
            this.folderCache.clear();
        }
        if (newRoot !== this.cloudRootFolder) {
            this.cloudRootFolder = newRoot;
            this.appRootId = null;
            this.vaultRootId = null;
            this.folderCache.clear();
            this.initPromise = null;
        }
    }

    /** Update caches after file upload/move operations. */
    cacheIdToPath(id: string, path: string): void {
        this.idToPathCache.set(id, path);
        this.resolvePathCache.set(id, path);
    }

    async ensureRootFolders(): Promise<string> {
        if (this.initPromise) {
            return this.initPromise;
        }

        this.initPromise = (async (): Promise<string> => {
            try {
                if (this.vaultRootId) {
                    return this.vaultRootId;
                }

                await this.log("=== ROOT DISCOVERY STARTED ===", "info");

                // 1. Ensure app root folder exists
                if (!this.appRootId) await this.getAppRootId();

                // Ensure appRootId is not null
                if (!this.appRootId) throw new Error("Failed to resolve App Root ID");

                // 2. Ensure vault root "ObsidianVaultSyncer/<VaultName>" exists
                const escapedVaultName = this.http.escapeQueryValue(this.vaultName);
                const query = `name = '${escapedVaultName}' and '${this.appRootId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
                const response = await this.http.fetchWithAuth(
                    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name,modifiedTime)`,
                );
                const data = (await response.json()) as DriveFileList;

                await this.log(
                    `Vault folder search for "${this.vaultName}" returned ${data.files?.length || 0} items`,
                    "system",
                );

                if (data.files && data.files.length > 0) {
                    if (data.files.length > 1) {
                        await this.log(
                            `WARNING! Multiple Vault folders detected in app root: ${data.files.map((f) => f.id).join(", ")}`,
                            "warn",
                        );
                        data.files.sort(
                            (a, b) =>
                                new Date(b.modifiedTime).getTime() -
                                new Date(a.modifiedTime).getTime(),
                        );
                    }
                    this.vaultRootId = data.files[0].id;
                    await this.log(
                        `Picking vault root from app root: ${this.vaultRootId}`,
                        "system",
                    );
                } else {
                    await this.log(
                        "Vault folder not found in app root. Performing GLOBAL search...",
                        "info",
                    );
                    const globalQuery = `name = '${escapedVaultName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
                    const globalResp = await this.http.fetchWithAuth(
                        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(globalQuery)}&fields=files(id,name,parents,modifiedTime)`,
                    );
                    const globalData = (await globalResp.json()) as DriveFileList;

                    if (globalData.files && globalData.files.length > 0) {
                        await this.log(
                            `Global search found ${globalData.files.length} possible vaults.`,
                            "system",
                        );
                        globalData.files.sort(
                            (a, b) =>
                                new Date(b.modifiedTime).getTime() -
                                new Date(a.modifiedTime).getTime(),
                        );
                        const bestMatch = globalData.files[0];
                        this.vaultRootId = bestMatch.id;
                        await this.log(
                            `Adopting global vault: ${this.vaultRootId} (Parent ID: ${bestMatch.parents?.join(", ")})`,
                            "system",
                        );

                        try {
                            const currentParent = bestMatch.parents?.[0];
                            if (currentParent && currentParent !== this.appRootId) {
                                await this.log(
                                    `Consolidating: Moving manually uploaded vault to ObsidianVaultSyncer...`,
                                    "system",
                                );
                                await this.http.fetchWithAuth(
                                    `https://www.googleapis.com/drive/v3/files/${this.vaultRootId}?addParents=${this.appRootId}&removeParents=${currentParent}`,
                                    {
                                        method: "PATCH",
                                    },
                                );
                            }
                        } catch (e) {
                            await this.log(
                                `Failed to move vault to app root (ignoring): ${String(e)}`,
                                "warn",
                            );
                        }
                    } else {
                        await this.log(
                            "No existing vault found anywhere. Creating new vault folder in app root...",
                            "info",
                        );
                        if (this.beforeVaultRootCreate) await this.beforeVaultRootCreate(await this.foldersInAppRoot());
                        this.vaultRootId = await this.createFolder(this.vaultName, this.appRootId);
                        await this.log(`Created new vault root: ${this.vaultRootId}`, "system");
                    }
                }

                if (!this.vaultRootId) throw new Error("Failed to resolve Vault Root ID");
                return this.vaultRootId;
            } catch (e) {
                // Clear cached promise so the next call retries instead of
                // returning the same stale rejection forever.
                this.initPromise = null;
                throw e;
            }
        })();

        return this.initPromise;
    }

    async resolveParentId(path: string, create: boolean = true): Promise<string> {
        const rootId = await this.ensureRootFolders();
        const parts = path.split("/").filter((p) => p);
        if (parts.length <= 1) return rootId;

        const folderPath = parts.slice(0, -1).join("/");

        // Check resolveCache first
        const existingPromise = this.resolveCache.get(folderPath);
        if (existingPromise) {
            try {
                return await existingPromise;
            } catch (e) {
                // If the cached promise was rejected (e.g. not found with create=false),
                // and we now want to create, we should proceed to try again.
                if (!create) throw e;
                this.resolveCache.delete(folderPath);
            }
        }

        const promise = (async () => {
            let currentParentId = rootId;
            const folderPathParts = parts.slice(0, -1);
            let pathAccumulator = "";

            for (const part of folderPathParts) {
                pathAccumulator += (pathAccumulator ? "/" : "") + part;

                // Also check folderCache within the loop
                if (this.folderCache.has(pathAccumulator)) {
                    currentParentId = this.folderCache.get(pathAccumulator)!;
                    continue;
                }

                currentParentId = await this.folderStep(pathAccumulator, part, currentParentId, create);

                // If this is a sub-path, we can cache its resolution as well
                if (pathAccumulator !== folderPath && !this.resolveCache.has(pathAccumulator)) {
                    this.resolveCache.set(pathAccumulator, Promise.resolve(currentParentId));
                }
            }
            return currentParentId;
        })();

        // Only cache if we are creating or if it succeeded.
        // To prevent "spoiling" the cache with a rejection when create=false,
        // we wrap it to catch errors and cleanup.
        this.resolveCache.set(folderPath, promise);

        try {
            return await promise;
        } catch (e) {
            // Cleanup cache on failure so next attempt (possibly with create=true) can retry
            if (this.resolveCache.get(folderPath) === promise) {
                this.resolveCache.delete(folderPath);
            }
            throw e;
        }
    }

    async resolveFullPath(fileId: string): Promise<string> {
        // Quick lookup for recently uploaded files or previously resolved ones
        const cachedPath = this.idToPathCache.get(fileId) || this.resolvePathCache.get(fileId);
        if (cachedPath) return cachedPath;

        let currentId = fileId;
        const pathParts: string[] = [];
        const encounteredIds: string[] = [];

        await this.ensureRootFolders();
        if (!this.vaultRootId) throw new Error("Vault root not initialized");

        while (true) {
            if (currentId === this.vaultRootId) break;

            // Check if we already know this ID is OUTSIDE the vault
            if (this.outsideFolderIds.has(currentId)) {
                encounteredIds.forEach((id) => this.outsideFolderIds.add(id));
                throw new Error("File is outside the vault root (cached)");
            }

            // Check if we already know the path for this intermediate folder
            const folderPath = this.resolvePathCache.get(currentId);
            if (folderPath) {
                pathParts.unshift(folderPath);
                break;
            }

            try {
                const response = await this.http.fetchWithAuth(
                    `https://www.googleapis.com/drive/v3/files/${currentId}?fields=id,name,parents`,
                );
                const file = (await response.json()) as { id?: string; name: string; parents?: string[] };

                if (!file.id) throw new CloudError(`File not found: ${currentId}`, "not-found");

                encounteredIds.push(currentId);
                pathParts.unshift(file.name);

                if (!file.parents || file.parents.length === 0) {
                    // Reached the root of Drive without hitting vaultRootId
                    // This means the file is OUTSIDE the vault.
                    encounteredIds.forEach((id) => this.outsideFolderIds.add(id));
                    throw new Error("File is outside the vault root");
                }
                currentId = file.parents[0];
            } catch (error) {
                // If it's a 403/404 or our own "outside" error, abort resolution
                // SyncManager will catch this at the getChanges level and mark as removed/ignored.
                if (isUnreachableFromVault(error)) {
                    encounteredIds.forEach((id) => this.outsideFolderIds.add(id));
                }
                throw error;
            }
        }

        const fullPath = pathParts.join("/");
        this.resolvePathCache.set(fileId, fullPath);
        return fullPath;
    }

    /**
     * The id of the folder `name` in `parentId` (the folder at `folderPath`), created
     * when missing and `create` is set. One look-up per folder path at a time: a
     * second caller waits for the first one's answer instead of creating it again.
     */
    private folderStep(folderPath: string, name: string, parentId: string, create: boolean): Promise<string> {
        const running = this.folderSteps.get(folderPath);
        if (running) {
            // A look-up without create that failed must not fail a caller that creates
            return create ? running.catch(() => this.folderStep(folderPath, name, parentId, true)) : running;
        }
        const step = (async () => {
            const query = `name = '${this.http.escapeQueryValue(
                name,
            )}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
            const response = await this.http.fetchWithAuth(
                `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name)`,
            );
            const data = (await response.json()) as DriveFileList;
            let id: string;
            if (data.files && data.files.length > 0) {
                id = data.files[0].id;
            } else if (create) {
                id = await this.createFolder(name, parentId);
                console.debug(`Vault Syncer: Created new folder: ${folderPath} (id=${id})`);
            } else {
                throw new CloudError(`Folder not found: ${folderPath}`, "not-found");
            }
            this.folderCache.set(folderPath, id);
            return id;
        })();
        this.folderSteps.set(folderPath, step);
        const forget = () => {
            if (this.folderSteps.get(folderPath) === step) this.folderSteps.delete(folderPath);
        };
        step.then(forget, forget);
        return step;
    }

    async createFolder(name: string, parentId?: string): Promise<string> {
        const metadata: { name: string; mimeType: string; parents?: string[] } = {
            name: name,
            mimeType: "application/vnd.google-apps.folder",
        };
        if (parentId) metadata.parents = [parentId];

        const data = await this.http.createItem<{ id: string }>(
            "https://www.googleapis.com/drive/v3/files",
            parentId,
            (extra) => ({
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...metadata, ...extra }),
            }),
            "id",
        );
        return data.id;
    }

    async ensureFoldersExist(
        folderPaths: string[],
        onProgress?: (current: number, total: number, name: string) => void,
    ): Promise<Record<string, string>> {
        const ids: Record<string, string> = {};
        // First ensure root folders exist
        await this.ensureRootFolders();

        // Deduplicate and group paths by depth
        const uniquePaths = Array.from(new Set(folderPaths));
        const depthMap = new Map<number, string[]>();

        for (const path of uniquePaths) {
            const depth = path.split("/").filter((p) => p).length;
            if (!depthMap.has(depth)) depthMap.set(depth, []);
            depthMap.get(depth)!.push(path);
        }

        // Sort depths and process each level
        const depths = Array.from(depthMap.keys()).sort((a, b) => a - b);
        const total = uniquePaths.length;
        let current = 0;

        const FOLDER_CONCURRENCY = 10;

        for (const depth of depths) {
            const foldersAtDepth = depthMap.get(depth)!;

            // Process folders at this depth in parallel (up to FOLDER_CONCURRENCY)
            for (let i = 0; i < foldersAtDepth.length; i += FOLDER_CONCURRENCY) {
                const chunk = foldersAtDepth.slice(i, i + FOLDER_CONCURRENCY);

                await Promise.all(
                    chunk.map(async (folderPath) => {
                        current++;
                        if (onProgress) onProgress(current, total, folderPath);

                        const parts = folderPath.split("/").filter((p) => p);
                        let currentParentId = this.vaultRootId!;
                        let pathAccumulator = "";

                        for (const part of parts) {
                            pathAccumulator += (pathAccumulator ? "/" : "") + part;

                            if (this.folderCache.has(pathAccumulator)) {
                                currentParentId = this.folderCache.get(pathAccumulator)!;
                                ids[pathAccumulator] = currentParentId;
                            } else {
                                currentParentId = await this.folderStep(pathAccumulator, part, currentParentId, true);
                                ids[pathAccumulator] = currentParentId;
                                // Also populate resolveCache for intermediate paths
                                if (!this.resolveCache.has(pathAccumulator)) {
                                    this.resolveCache.set(
                                        pathAccumulator,
                                        Promise.resolve(currentParentId),
                                    );
                                }
                            }
                        }
                    }),
                );
            }
        }
        return ids;
    }

    /** Whether this id is a folder whose path is cached here */
    holdsFolderId(id: string): boolean {
        if (this.idToPathCache.has(id)) return true;
        for (const v of this.folderCache.values()) if (v === id) return true;
        return false;
    }

    /** Clear folder and resolve caches. Called at start of listFiles for fresh state. */
    /**
     * A folder was renamed, moved or deleted (maybe by another device): every path
     * cached from it, in either direction, may be stale. Resolving a changed note
     * through a stale folder entry reported it under the folder's old name.
     */
    forgetPaths(): void {
        this.folderCache.clear();
        this.resolveCache.clear();
        this.folderSteps.clear();
        this.idToPathCache.clear();
        this.resolvePathCache.clear();
        this.outsideFolderIds.clear();
    }

    clearFolderCaches(): void {
        this.vaultRootId = null;
        this.initPromise = null;
        this.folderCache.clear();
        this.resolveCache.clear();
        this.folderSteps.clear();
    }

    /** Get folder ID by name, optionally within a parent. */
    async getFolderIdByName(name: string, parentId?: string): Promise<string | null> {
        const safeName = name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
        let query = `name = '${safeName}' and trashed = false and mimeType = 'application/vnd.google-apps.folder'`;
        if (parentId) {
            const safeParentId = parentId.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
            query += ` and '${safeParentId}' in parents`;
        }
        const resp = await this.http.fetchWithAuth(
            `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name)`,
        );
        const data = (await resp.json()) as DriveFileList;
        return data.files?.[0]?.id || null;
    }
}

/**
 * True when a path-resolution error means the item is genuinely not part of the
 * vault (outside the vault root, deleted, or not accessible), as opposed to a
 * transient failure (network, rate limit, 5xx) that must not be mistaken for a
 * deletion.
 */
export function isUnreachableFromVault(error: unknown): boolean {
    if (!error) return false;
    const err = error as { status?: number; message?: string };
    if (err.status === 404 || err.status === 403) return true;
    const msg: string = err.message ?? "";
    return (
        msg.includes("outside") ||
        msg.includes("404") ||
        msg.includes("403") ||
        msg.startsWith("File not found")
    );
}
