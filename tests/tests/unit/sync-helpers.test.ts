/**
 * @file sync-helpers.ts Unit Tests
 *
 * @description
 * Tests for sync-helpers module to achieve 100% coverage:
 * - downloadRemoteIndex (lines 17-22)
 * - getThresholdBytes (lines 24-26)
 * - computeLocalHash (lines 6-15)
 * - generateTransferId (lines 28-30)
 * - markPendingTransfer (lines 32-44)
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
    computeLocalHash,
    downloadRemoteIndex,
    getThresholdBytes,
    generateTransferId,
    markPendingTransfer,
    buildRemoteIndexPayload,
    checkIndexOverwrite,
    owesIndexUpload,
    pendingPullsOf,
} from "../../../src/sync-manager/sync-helpers";
import type { SyncContext } from "../../../src/sync-manager/context";
import type { LocalFileIndex } from "../../../src/sync-manager/types";
import type { CloudAdapter } from "../../../src/types/adapter";
import { MockCloudAdapter } from "../../helpers/mock-cloud-adapter";

describe("sync-helpers", () => {
    let mockAdapter: MockCloudAdapter;
    let baseCtx: Partial<SyncContext>;

    beforeEach(() => {
        mockAdapter = new MockCloudAdapter();
        baseCtx = {
            adapter: mockAdapter as unknown as CloudAdapter,
            e2eeEnabled: false,
            settings: {
                largeFileThresholdMB: 10,
                concurrency: 2,
                remoteTrashRetentionDays: 30,
                autoKeepRevisionDays: -1,
                notificationLevel: "standard",
                showSyncStatus: false,
                conflictResolutionStrategy: "smart-merge",
                enableLogging: false,
                isDeveloperMode: false,
                exclusionPatterns: "",
                desktopExclusionPatterns: "",
                mobileExclusionPatterns: "",
                bgTransferIntervalSec: 0,
                syncAppearance: true,
                syncCommunityPlugins: true,
                syncCoreConfig: true,
                syncImagesAndMedia: true,
                syncDotfiles: false,
                syncPluginSettings: true,
                syncFlexibleData: true,
                syncDeviceLogs: false,
                syncWorkspace: false,
                hasCompletedFirstSync: false,
                e2eeEnabled: false,
                deferLargeOnCellular: false,
                deferLargeOnLowBattery: false,
            },
            localIndex: {},
        };
    });

    describe("downloadRemoteIndex", () => {
        it("should return data.index when it exists (line 21)", async () => {
            const testIndex: LocalFileIndex = {
                "notes/test.md": {
                    fileId: "file_1",
                    mtime: Date.now(),
                    size: 100,
                    hash: "abc123",
                },
            };

            // Upload a valid index file with 'index' property
            const indexData = { index: testIndex, version: 1 };
            const uploaded = await mockAdapter.uploadFile(
                "sync-index.json",
                new TextEncoder().encode(JSON.stringify(indexData)).buffer as ArrayBuffer,
                Date.now(),
            );

            const ctx = baseCtx as SyncContext;
            const result = await downloadRemoteIndex(ctx, uploaded.id);

            expect(result).toEqual(testIndex);
        });

        it("should return empty object when data.index is undefined (line 21 - coverage for || {})", async () => {
            // Upload a file without 'index' property (to trigger the || {} fallback)
            const dataWithoutIndex = { version: 1, deviceId: "test" };
            const uploaded = await mockAdapter.uploadFile(
                "sync-index-no-index.json",
                new TextEncoder().encode(JSON.stringify(dataWithoutIndex)).buffer as ArrayBuffer,
                Date.now(),
            );

            const ctx = baseCtx as SyncContext;
            const result = await downloadRemoteIndex(ctx, uploaded.id);

            expect(result).toEqual({});
        });

        it("should return empty object when data.index is null (line 21 - coverage for || {})", async () => {
            // Upload a file with null index (to trigger the || {} fallback)
            const dataWithNullIndex = { index: null, version: 1 };
            const uploaded = await mockAdapter.uploadFile(
                "sync-index-null.json",
                new TextEncoder().encode(JSON.stringify(dataWithNullIndex)).buffer as ArrayBuffer,
                Date.now(),
            );

            const ctx = baseCtx as SyncContext;
            const result = await downloadRemoteIndex(ctx, uploaded.id);

            expect(result).toEqual({});
        });
    });

    describe("getThresholdBytes", () => {
        it("should return correct bytes for largeFileThresholdMB (line 25)", () => {
            const ctx = {
                ...baseCtx,
                settings: { largeFileThresholdMB: 5 },
            } as SyncContext;

            const result = getThresholdBytes(ctx);

            expect(result).toBe(5 * 1024 * 1024);
        });

        it("should return 0 when largeFileThresholdMB is 0 (line 25)", () => {
            const ctx = {
                ...baseCtx,
                settings: { largeFileThresholdMB: 0 },
            } as SyncContext;

            const result = getThresholdBytes(ctx);

            expect(result).toBe(0);
        });

        it("should return 0 when largeFileThresholdMB is undefined (line 25 - coverage for ?? 0)", () => {
            const ctx = {
                ...baseCtx,
                settings: {},
            } as SyncContext;

            const result = getThresholdBytes(ctx);

            expect(result).toBe(0);
        });

        it("should return correct bytes for decimal MB values (line 25)", () => {
            const ctx = {
                ...baseCtx,
                settings: { largeFileThresholdMB: 1.5 },
            } as SyncContext;

            const result = getThresholdBytes(ctx);

            expect(result).toBe(1.5 * 1024 * 1024);
        });
    });

    describe("computeLocalHash", () => {
        it("should compute MD5 hash when E2EE is disabled", async () => {
            const ctx = {
                ...baseCtx,
                e2eeEnabled: false,
            } as SyncContext;

            const content = new TextEncoder().encode("test content").buffer as ArrayBuffer;
            const indexEntry = { hash: "abc123" };

            const result = await computeLocalHash(ctx, content, indexEntry);

            expect(result.localHash).toBeDefined();
            expect(result.localHash.length).toBe(32); // MD5 is 32 hex chars
            expect(result.compareHash).toBe("abc123");
        });

        it("should compute content hash and use plainHash when E2EE is enabled and plainHash exists", async () => {
            const ctx = {
                ...baseCtx,
                e2eeEnabled: true,
            } as SyncContext;

            const content = new TextEncoder().encode("test content").buffer as ArrayBuffer;
            const indexEntry = { hash: "encrypted_hash", plainHash: "plain_abc123" };

            const result = await computeLocalHash(ctx, content, indexEntry);

            expect(result.localHash).toBeDefined();
            expect(result.compareHash).toBe("plain_abc123");
        });

        it("should compute MD5 hash when E2EE is enabled but plainHash is missing", async () => {
            const ctx = {
                ...baseCtx,
                e2eeEnabled: true,
            } as SyncContext;

            const content = new TextEncoder().encode("test content").buffer as ArrayBuffer;
            const indexEntry = { hash: "encrypted_hash" };

            const result = await computeLocalHash(ctx, content, indexEntry);

            expect(result.localHash).toBeDefined();
            expect(result.localHash.length).toBe(32); // MD5 is 32 hex chars
            expect(result.compareHash).toBe("encrypted_hash");
        });
    });

    describe("generateTransferId", () => {
        it("should generate unique transfer IDs for push direction", () => {
            const id1 = generateTransferId("push");
            const id2 = generateTransferId("push");

            expect(id1).toMatch(/^bg-push-\d+-[a-z0-9]+$/);
            expect(id2).toMatch(/^bg-push-\d+-[a-z0-9]+$/);
            expect(id1).not.toBe(id2);
        });

        it("should generate unique transfer IDs for pull direction", () => {
            const id1 = generateTransferId("pull");
            const id2 = generateTransferId("pull");

            expect(id1).toMatch(/^bg-pull-\d+-[a-z0-9]+$/);
            expect(id2).toMatch(/^bg-pull-\d+-[a-z0-9]+$/);
            expect(id1).not.toBe(id2);
        });
    });

    describe("markPendingTransfer", () => {
        it("should mark pending transfer for existing local index entry", () => {
            const ctx = {
                ...baseCtx,
                localIndex: {
                    "notes/test.md": {
                        fileId: "file_1",
                        mtime: Date.now(),
                        size: 100,
                        hash: "abc123",
                    },
                },
            } as unknown as SyncContext;

            const beforeTime = Date.now();
            markPendingTransfer(ctx, "notes/test.md", "push", "snapshot_abc");
            const afterTime = Date.now();

            const entry = ctx.localIndex["notes/test.md"];
            expect(entry.pendingTransfer).toBeDefined();
            expect(entry.pendingTransfer?.direction).toBe("push");
            expect(entry.pendingTransfer?.snapshotHash).toBe("snapshot_abc");
            expect(entry.pendingTransfer?.enqueuedAt).toBeGreaterThanOrEqual(beforeTime);
            expect(entry.pendingTransfer?.enqueuedAt).toBeLessThanOrEqual(afterTime);
        });

        it("should do nothing when local index entry does not exist", () => {
            const ctx = {
                ...baseCtx,
                localIndex: {},
            } as SyncContext;

            // Should not throw
            markPendingTransfer(ctx, "notes/nonexistent.md", "pull", "snapshot_xyz");

            expect(ctx.localIndex["notes/nonexistent.md"]).toBeUndefined();
        });

        it("should mark pending transfer with pull direction", () => {
            const ctx = {
                ...baseCtx,
                localIndex: {
                    "notes/test.md": {
                        fileId: "file_1",
                        mtime: Date.now(),
                        size: 100,
                        hash: "abc123",
                    },
                },
            } as unknown as SyncContext;

            markPendingTransfer(ctx, "notes/test.md", "pull", "snapshot_def");

            const entry = ctx.localIndex["notes/test.md"];
            expect(entry.pendingTransfer?.direction).toBe("pull");
            expect(entry.pendingTransfer?.snapshotHash).toBe("snapshot_def");
        });
    });
});

describe("checkIndexOverwrite (shared index uploaded by two devices at once)", () => {
    const INDEX = ".obsidian/plugins/cardinal-vault-syncer/data/remote/sync-index.json";
    const makeCtx = (adapter: MockCloudAdapter) =>
        ({
            adapter: adapter as unknown as CloudAdapter,
            index: {},
            localIndex: {},
            pluginDataPath: INDEX,
            settings: { exclusionPatterns: "", desktopExclusionPatterns: "", mobileExclusionPatterns: "" },
            log: vi.fn(async () => {}),
        }) as unknown as SyncContext;
    const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

    it("asks for another upload when another device's index landed between our read and our upload", async () => {
        const adapter = new MockCloudAdapter();
        const ctx = makeCtx(adapter);
        await buildRemoteIndexPayload(ctx); // reads the cloud's index (none yet)
        await adapter.uploadFile(INDEX, bytes("other device"), Date.now());
        const ours = await adapter.uploadFile(INDEX, bytes("ours"), Date.now());
        await checkIndexOverwrite(ctx, ours);
        expect(owesIndexUpload(ctx)).toBe(true);
    });

    it("pulls files that only the replaced index listed", async () => {
        const adapter = new MockCloudAdapter();
        const ctx = makeCtx(adapter);
        (ctx as unknown as { dirtyPaths: Map<string, number> }).dirtyPaths = new Map();
        await buildRemoteIndexPayload(ctx);
        const theirs = await adapter.uploadFile("notes/theirs.md", bytes("x"), Date.now());
        const theirIndex = {
            formatVersion: 1,
            provider: "mock",
            startPageToken: null,
            index: { "notes/theirs.md": { fileId: theirs.id, mtime: 1, size: 1, hash: theirs.hash } },
        };
        await adapter.uploadFile(INDEX, bytes(JSON.stringify(theirIndex)), Date.now());
        const ours = await adapter.uploadFile(INDEX, bytes(JSON.stringify({ ...theirIndex, index: {} })), Date.now());
        await checkIndexOverwrite(ctx, ours);
        expect(owesIndexUpload(ctx)).toBe(true);
        expect(pendingPullsOf(ctx).get(theirs.id)?.file.path).toBe("notes/theirs.md");
    });

    it("also notices it when our upload was sent first but reached the cloud last", async () => {
        // The modified time of a revision is the one the uploader sent: an upload that
        // waited on a slow network carries an earlier time than the index another
        // device uploaded meanwhile. Ordered by that time, ours looked like the first
        // revision, the other index was missed, and its files stayed out of the
        // shared index (settings-matrix combo-20 seed 5).
        const adapter = new MockCloudAdapter();
        const ctx = makeCtx(adapter);
        await buildRemoteIndexPayload(ctx); // reads the cloud's index (none yet)
        const sentAt = Date.now() - 5_000;
        await adapter.uploadFile(INDEX, bytes("other device"), Date.now());
        const ours = await adapter.uploadFile(INDEX, bytes("ours"), sentAt);
        await checkIndexOverwrite(ctx, ours);
        expect(owesIndexUpload(ctx)).toBe(true);
    });

    it("does nothing when ours directly follows the version we merged with", async () => {
        const adapter = new MockCloudAdapter();
        const ctx = makeCtx(adapter);
        await adapter.uploadFile(INDEX, bytes("earlier"), Date.now());
        await buildRemoteIndexPayload(ctx).catch(() => undefined);
        const ours = await adapter.uploadFile(INDEX, bytes("ours"), Date.now());
        await checkIndexOverwrite(ctx, ours);
        expect(owesIndexUpload(ctx)).toBe(false);
    });
});
