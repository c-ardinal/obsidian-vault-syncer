/**
 * Folder operations between devices, on the real Google Drive adapter.
 *
 * On the in-memory cloud keyed by path a folder has no item of its own: a folder
 * move there falls back to moving file by file. Drive keeps folders as items with ids:
 * a folder rename is ONE change (the children keep their parent id and are not
 * listed), and two requests that each create a missing folder leave two folders
 * of the same name. Here every device runs the real GoogleDriveAdapter, path
 * resolver and HTTP client against FakeDriveServer, which answers like Drive.
 *
 * @pass_criteria
 * - several uploads into a new folder create that folder once on Drive
 * - a folder renamed on one device: every device ends with the notes under the
 *   new name, contents intact, nothing left under the old name
 * - a note edited on another device while its folder was renamed keeps the edit
 * - a folder renamed on one device stays one folder on Drive (the notes moved with
 *   it do not make a second folder of the new name)
 * - a folder deleted on one device: its notes are gone everywhere
 * - no empty old folder stays behind on the other device or comes back in the
 *   cloud after a folder rename or delete
 * - a note edited on another device after a rename it already knows the folder of
 *   arrives under the new folder name (cached folder paths are not used stale)
 * - a folder deleted on one device while another device added a note to it: the
 *   new note is kept everywhere (Drive removes a folder with all it holds)
 * - a note pulled into a folder renamed here but not pushed yet moves with it
 * - a note made in a folder and the folder renamed before any sync: uploaded
 *   under the new name (it was dropped)
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { setup } from "./drive-setup";
import { drive } from "./simulation";
import type { CloudAdapter } from "../../src/types/adapter";

describe("folders between devices on Drive", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("creates a new folder once when several files go into it at the same time", async () => {
        const { make, sync, cloud } = await setup();
        const a = await make("A");
        await a.userCreate("Projects/one.md", "one");
        await a.userCreate("Projects/sub/two.md", "two");
        await a.userCreate("Projects/sub/three.md", "three");
        await sync(a);
        expect(cloud()).toEqual([
            "Projects/",
            "Projects/one.md",
            "Projects/sub/",
            "Projects/sub/three.md",
            "Projects/sub/two.md",
        ]);
    });

    it("follows a folder rename on every device, contents intact", async () => {
        const { make, sync, syncAll, cloud, files, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Projects/one.md", "one");
        await sync(a);
        await a.userCreate("Projects/sub/two.md", "two");
        await sync(a);
        await sync(b);
        expect(await a.userRenameFolder("Projects", "Work")).toBe(true);
        await syncAll([a, b]);

        const expected = { "Work/one.md": "one", "Work/sub/two.md": "two" };
        expect(cloud()).toEqual(["Work/", "Work/one.md", "Work/sub/", "Work/sub/two.md"]);
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
        expect(folders(b)).toEqual(["Work", "Work/sub"]);
    });

    it("moves every note of a renamed folder when one of them arrived under the new name before", async () => {
        const { make, sync, syncAll, cloudFiles, files, renameOnDrive } = await setup();
        const a = await make("A");
        // B's first look at the page shows the notes only; the folder's change follows
        let hideFolders = false;
        const b = await make("B", (ad) => {
            const getChanges = ad.getChanges!.bind(ad);
            ad.getChanges = async (token: string) => {
                const page = await getChanges(token);
                if (!hideFolders) return page;
                return {
                    changes: page.changes.filter((c) => c.file?.kind !== "folder"),
                    newStartPageToken: token,
                };
            };
        });
        await a.userCreate("Projects/one.md", "one\n");
        await a.userCreate("Projects/two.md", "two\n");
        await sync(a);
        await syncAll([a, b]);
        await a.userEdit("Projects/one.md", "one\nedited\n");
        await sync(a);
        await renameOnDrive("Projects", "Work");
        hideFolders = true;
        await sync(b);
        hideFolders = false;
        await sync(b);
        // Without waiting for a full scan
        expect(files(b)).toEqual({ "Work/one.md": "one\nedited\n", "Work/two.md": "two\n" });
        await syncAll([b, a]);

        const expected = { "Work/one.md": "one\nedited\n", "Work/two.md": "two\n" };
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(b)).toEqual(expected);
        expect(files(a)).toEqual(expected);
    });

    it("follows a folder rename on a later sync when listing the folder failed", async () => {
        const { make, sync, syncAll, cloudFiles, files, renameOnDrive } = await setup();
        const a = await make("A");
        let failListing = false;
        let failed = 0;
        const b = await make("B", (ad) => {
            const listFiles = ad.listFiles.bind(ad);
            ad.listFiles = async (folderId?: string) => {
                if (failListing && folderId) {
                    failed++;
                    throw new Error("network down");
                }
                return listFiles(folderId);
            };
        });
        await a.userCreate("Projects/one.md", "one\n");
        await sync(a);
        await syncAll([a, b]);
        await renameOnDrive("Projects", "Work");
        failListing = true;
        await vi.advanceTimersByTimeAsync(50);
        await drive(b.startSync("manual-sync", false), 600_000);
        failListing = false;
        expect(failed).toBeGreaterThan(0);
        await sync(b);
        // Without waiting for a full scan
        expect(files(b)).toEqual({ "Work/one.md": "one\n" });
        await syncAll([b, a]);

        const expected = { "Work/one.md": "one\n" };
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(b)).toEqual(expected);
        expect(files(a)).toEqual(expected);
    });

    it("follows two folder renames of one page when listing the second folder failed", async () => {
        const { make, sync, syncAll, cloudFiles, files, renameOnDrive } = await setup();
        const a = await make("A");
        let failAfter = Infinity;
        const b = await make("B", (ad) => {
            const listFiles = ad.listFiles.bind(ad);
            ad.listFiles = async (folderId?: string) => {
                if (folderId && --failAfter < 0) throw new Error("network down");
                return listFiles(folderId);
            };
        });
        await a.userCreate("Alpha/one.md", "one\n");
        await a.userCreate("Beta/two.md", "two\n");
        await syncAll([a, b]);
        await renameOnDrive("Alpha", "Alpha2");
        await renameOnDrive("Beta", "Beta2");
        // The first folder of the page is listed, the next listing fails
        failAfter = 1;
        await vi.advanceTimersByTimeAsync(50);
        await drive(b.startSync("manual-sync", false), 600_000);
        expect(failAfter).toBeLessThan(0);
        failAfter = Infinity;
        await sync(b);
        const expected = { "Alpha2/one.md": "one\n", "Beta2/two.md": "two\n" };
        expect(files(b)).toEqual(expected);
        await syncAll([b, a]);
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(a)).toEqual(expected);
    });

    it("follows a folder renamed and then renamed back to its first name", async () => {
        const { make, sync, syncAll, cloudFiles, files, renameOnDrive } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Projects/one.md", "one\n");
        await sync(a);
        // B sees the new folder (and lists it: nothing to move)
        await syncAll([b, a]);
        await renameOnDrive("Projects", "Work");
        await sync(b);
        expect(files(b)).toEqual({ "Work/one.md": "one\n" });
        await renameOnDrive("Work", "Projects");
        await sync(b);
        const expected = { "Projects/one.md": "one\n" };
        expect(files(b)).toEqual(expected);
        await syncAll([b, a]);
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(a)).toEqual(expected);
    });

    it("keeps an edit made on another device while the folder was renamed", async () => {
        const { make, sync, syncAll, cloudFiles, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Projects/one.md", "one\n");
        await sync(a);
        await sync(b);
        expect(await a.userRenameFolder("Projects", "Work")).toBe(true);
        await b.userEdit("Projects/one.md", "one\nedited on B\n");
        await syncAll([a, b], 3);

        const expected = { "Work/one.md": "one\nedited on B\n" };
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
    });

    it("deletes a folder's notes on every device", async () => {
        const { make, sync, syncAll, cloudFiles, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Old/one.md", "one");
        await sync(a);
        await a.userCreate("Old/sub/two.md", "two");
        await a.userCreate("Keep.md", "keep");
        await sync(a);
        await sync(b);
        await a.ops.rmdir("Old", true);
        await syncAll([a, b]);

        expect(cloudFiles()).toEqual(["Keep.md"]);
        expect(files(a)).toEqual({ "Keep.md": "keep" });
        expect(files(b)).toEqual({ "Keep.md": "keep" });
    });

    it("takes a note edited after its folder was renamed elsewhere to the new name", async () => {
        const { make, sync, syncAll, cloudFiles, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Projects/one.md", "one\n");
        await sync(a);
        await sync(b);
        // B resolves the folder's path once (and keeps it)
        await b.userEdit("Projects/one.md", "one\nB\n");
        await sync(b);
        await sync(a);
        expect(await a.userRenameFolder("Projects", "Work")).toBe(true);
        await sync(a);
        // The rename and a later edit of the note reach B in one page of changes
        await a.userEdit("Work/one.md", "one\nB\nA\n");
        await sync(a);
        await syncAll([a, b]);

        const expected = { "Work/one.md": "one\nB\nA\n" };
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
    });

    it("keeps a note another device added to a folder deleted here", async () => {
        const { make, sync, syncAll, cloudFiles, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Old/one.md", "one");
        await sync(a);
        await sync(b);
        await a.ops.rmdir("Old", true);
        await b.userCreate("Old/new.md", "new on B");
        await sync(b);
        await syncAll([a, b]);

        const expected = { "Old/new.md": "new on B" };
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
    });

    it("deletes this device's notes one by one when the folder holds a note over its size limit", async () => {
        const { make, sync, syncAll, cloudFiles, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        (a.ctx.settings as { desktopMaxFileSizeMB: number }).desktopMaxFileSizeMB = 1;
        await a.userCreate("Old/one.md", "one");
        await a.userCreate("Old/two.md", "two");
        await sync(a);
        await sync(b);
        const big = "x".repeat(1024 * 1024 + 10);
        await b.userCreate("Old/big.md", big);
        await sync(b);
        await a.ops.rmdir("Old", true);
        await sync(a);
        // Already after this one sync (not left for a later one)
        expect(cloudFiles()).toEqual(["Old/big.md"]);
        await syncAll([a, b]);

        // A's deleted notes are gone; the note A never had stays
        expect(cloudFiles()).toEqual(["Old/big.md"]);
        expect(files(a)).toEqual({});
        expect(files(b)).toEqual({ "Old/big.md": big });
    });

    it("moves a note pulled into a folder renamed here with the folder", async () => {
        const { make, sync, syncAll, cloudFiles, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Projects/one.md", "one");
        await sync(a);
        await sync(b);
        expect(await a.userRenameFolder("Projects", "Work")).toBe(true);
        await b.userCreate("Projects/two.md", "two");
        await sync(b);
        await syncAll([a, b]);

        const expected = { "Work/one.md": "one", "Work/two.md": "two" };
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
    });

    it("uploads a new note whose folder was renamed before it was synced", async () => {
        const { make, sync, cloudFiles, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await sync(a);
        await sync(b);
        await a.userCreate("Draft/new.md", "new");
        expect(await a.userRenameFolder("Draft", "Final")).toBe(true);
        // Without a full vault scan (that one would find the note anyway)
        await sync(a);
        await sync(b);

        const expected = { "Final/new.md": "new", "Keep.md": "keep" };
        expect(cloudFiles()).toEqual(Object.keys(expected));
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
    });

    it("leaves no empty old folder behind after a folder rename or delete", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Projects/one.md", "one");
        await a.userCreate("Old/two.md", "two");
        await sync(a);
        await sync(b);
        expect(await a.userRenameFolder("Projects", "Work")).toBe(true);
        await a.ops.rmdir("Old", true);
        await syncAll([a, b]);

        expect(cloud()).toEqual(["Work/", "Work/one.md"]);
        expect(folders(b)).toEqual(["Work"]);
    });
});
