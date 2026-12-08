/**
 * Folder and file create / move / rename / delete between devices on Drive,
 * checked on the folders each device ends with (not only on the files).
 *
 * @pass_criteria
 * - an empty folder made on one device appears on every device (nested too)
 * - an empty folder renamed or moved: every device has it at the new place only
 * - an empty folder deleted: gone on every device and in the cloud
 * - a folder moved under another parent (with notes and empty subfolders): every
 *   device has it at the new place only, nothing left at the old place (a move,
 *   not a copy), contents intact, and Drive holds the folder once
 * - a folder deleted with subfolders: gone everywhere
 * - a device joining later gets the empty folders too
 * - a full vault scan afterwards brings nothing back
 * - the tree listing owed after a new change-feed cursor is tried again when it
 *   failed (folder changes before the cursor still arrive)
 * - a folder inside a folder this device leaves out (media toggle) is not taken
 *   for one deleted here by the scan: it stays in the cloud and on both devices
 * - a folder first seen while left out here is made here once let in, not
 *   deleted from the cloud
 * - an empty folder renamed in letter case only follows on a case-insensitive disk
 * - a folder that left the cloud and could not be removed here (busy) is removed
 *   later, not pushed back
 * - a folder made here while the app was closed, inside one another device
 *   deleted meanwhile, is kept and pushed (with its parent), not removed with it
 * - two folders swapped through a temporary name: each keeps its own subfolders
 *   on the other device
 * - a note replaced by an empty folder of the same name: the other device gets
 *   the folder once the note is gone, and does not delete it from the cloud
 * - a folder deleted on one device while another made a subfolder in it, or moved
 *   a synced folder into it: that subfolder stays (as a new note there would),
 *   with its parent
 * - a folder deleted here while the app was closed, holding files this device
 *   leaves out: only the files synced here go, the folder and the files left out
 *   stay in the cloud and on the other device (the same for such a folder moved
 *   into a folder that is then deleted before the push, whose synced notes are
 *   still deleted: they were elsewhere in the cloud, not in the folder removed)
 * - a new note uploaded into a folder right before another device removes that
 *   folder (after its last check): kept on its device and sent again, not lost
 * - an empty folder deleted here while its creation is being pushed (its delete
 *   event still on its way) is not made again from the cloud, and goes everywhere
 * - a folder renamed here (not pushed yet) whose last note another device deleted
 *   meanwhile keeps its new name: not removed as emptied by the pull, the rename
 *   reaches the cloud
 * - a folder another device made where this one moved a folder away (not pushed
 *   yet) is made here too
 * - a folder deleted here right after its notes were moved out of it (the move
 *   failed once) goes from the cloud once they left it, the notes stay
 * - a folder renamed here while another device deleted it and made a new one of
 *   that name: the new one stays where it is, with its notes
 * - a folder another device made inside a folder deleted here, after this device's
 *   pull and before its push removes that folder: kept, with its parent
 * - a folder renamed here right after a pull followed the move of a folder inside
 *   it (before that one was removed here): the moved one is not left behind
 * - a folder deleted elsewhere inside a folder renamed here (rename not pushed yet):
 *   gone from the renamed folder too
 * - a folder another device made inside a folder renamed here (rename not pushed
 *   yet): made here at its place in the renamed folder
 * - a note whose pull failed here, in a folder this device renamed since (and
 *   pushed): pulled into the renamed folder, the old one not made again
 * - a note edited elsewhere, its folder renamed here during the download of that
 *   edit: the edit is pulled into the renamed folder later
 * - a new folder renamed and back before its first push: still pushed
 * - a folder moved out of a folder renamed before (neither pushed yet): the cloud
 *   folder is moved, with the folders inside it
 * - a folder moved out of a folder then deleted, the move failing once: the
 *   folder is not removed with the deleted one, and moved next sync
 * - a note deleted elsewhere, its folder renamed here while the pull runs: the
 *   note is deleted at its new place
 * - one folder moved on two devices to different places: the later move wins, the
 *   folders inside it follow on every device
 * - a folder renamed here onto a name another device made meanwhile: its notes
 *   join that folder, the old folder goes from the cloud
 * - a note deleted here while its merged version (a push conflict) uploads: the
 *   deletion is pushed next
 * - new folders renamed before their first push, the rename seen by the vault
 *   events only after that push started: the folders inside are pushed too
 * - a new folder renamed, its creation's response lost, renamed back before the
 *   retry: no folder is left in the cloud at the name in between
 * - a folder under a name Windows cannot store: left in the cloud only there, the
 *   sync goes on (and the folder is not taken for one deleted there)
 * - folders moved out of folders moved before, three deep (none pushed yet): each
 *   cloud folder is moved, with the folders inside it
 * - a folder holding an empty folder renamed onto a folder made elsewhere
 *   meanwhile: the empty folder joins too, before the old folder goes
 * - folders renamed on a device leaving images and media out (no folder moves
 *   as a whole there): empty folders and folders inside follow without a full
 *   scan, a folder still holding an image left out stays in the cloud
 * - a folder renamed after images and media were turned off (the image still in
 *   the index): the image and its folder stay in the cloud
 * - folders deleted on a device leaving images and media out: empty folders and
 *   folders inside go from the cloud, a folder holding an image stays
 * - a folder tree moved out of the vault in Drive and back (Drive reports the top
 *   folder only): the empty folders inside come back too
 * - a folder deleted here that the cloud keeps (a note made elsewhere, not pulled
 *   here yet, inside): the folder is here again, also once that note is deleted
 * - a folder moved out of a folder renamed inside a folder renamed before (none
 *   pushed yet): its cloud folder is moved, with the folders inside it
 * - a folder deleted elsewhere inside a folder renamed inside a folder renamed
 *   before (none pushed yet): it is gone here too, not pushed again
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { setup } from "./drive-setup";
import { drive } from "./simulation";
import { scanLocalFolders } from "../../src/sync-manager/folder-sync";
import { scanVaultChanges } from "../../src/sync-manager/sync-scan";

describe("folder and file operations between devices (folders checked too)", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("an empty folder made on one device appears on the other", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, b]);
        await a.ops.createFolder("Empty");
        await a.ops.createFolder("Deep");
        await a.ops.createFolder("Deep/er");
        await a.ops.createFolder("Deep/er/est");
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Deep/", "Deep/er/", "Deep/er/est/", "Empty/", "Keep.md"]);
        expect(folders(b)).toEqual(["Deep", "Deep/er", "Deep/er/est", "Empty"]);
        await sync(b, true);
        await sync(a, true);
        expect(folders(a)).toEqual(["Deep", "Deep/er", "Deep/er/est", "Empty"]);
    });

    it("an empty folder renamed and moved on one device moves on the other", async () => {
        const { make, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("Empty");
        await a.ops.createFolder("Target");
        await a.userCreate("Target/n.md", "n");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Empty", "Target"]);
        expect(await a.userRenameFolder("Empty", "Renamed")).toBe(true);
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Renamed", "Target"]);
        expect(await a.userRenameFolder("Renamed", "Target/Renamed")).toBe(true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Target/", "Target/Renamed/", "Target/n.md"]);
        expect(folders(b)).toEqual(["Target", "Target/Renamed"]);
    });

    it("an empty folder deleted on one device goes on the other", async () => {
        const { make, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("Empty");
        await a.ops.createFolder("Outer");
        await a.ops.createFolder("Outer/inner");
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Empty", "Outer", "Outer/inner"]);
        await a.ops.rmdir("Empty", true);
        await a.ops.rmdir("Outer/inner", true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "Outer/"]);
        expect(folders(b)).toEqual(["Outer"]);
        expect(folders(a)).toEqual(["Outer"]);
    });

    it("a folder moved under another parent is moved (not copied) on the other device", async () => {
        const { make, sync, syncAll, cloud, files, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Projects/alpha/one.md", "one");
        await a.userCreate("Projects/alpha/sub/two.md", "two");
        await a.ops.createFolder("Projects/alpha/empty");
        await a.userCreate("Archive/old.md", "old");
        await syncAll([a, b]);
        expect(await a.userRenameFolder("Projects/alpha", "Archive/alpha")).toBe(true);
        await syncAll([a, b]);
        const expected = {
            "Archive/alpha/one.md": "one",
            "Archive/alpha/sub/two.md": "two",
            "Archive/old.md": "old",
        };
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
        const dirs = ["Archive", "Archive/alpha", "Archive/alpha/empty", "Archive/alpha/sub", "Projects"];
        expect(folders(a)).toEqual(dirs);
        expect(folders(b)).toEqual(dirs);
        expect(cloud()).toEqual([
            "Archive/",
            "Archive/alpha/",
            "Archive/alpha/empty/",
            "Archive/alpha/one.md",
            "Archive/alpha/sub/",
            "Archive/alpha/sub/two.md",
            "Archive/old.md",
            "Projects/",
        ]);
        await sync(b, true);
        await sync(a, true);
        expect(files(b)).toEqual(expected);
        expect(folders(b)).toEqual(dirs);
    });

    it("a folder moved into a new folder and its notes renamed in the same sync", async () => {
        const { make, syncAll, cloud, files, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("P/one.md", "one");
        await a.userCreate("P/two.md", "two");
        await syncAll([a, b]);
        await a.ops.createFolder("New");
        expect(await a.userRenameFolder("P", "New/P")).toBe(true);
        expect(await a.userRename("New/P/one.md", "New/P/uno.md")).toBe(true);
        await syncAll([a, b]);
        const expected = { "New/P/two.md": "two", "New/P/uno.md": "one" };
        expect(files(a)).toEqual(expected);
        expect(files(b)).toEqual(expected);
        expect(folders(b)).toEqual(["New", "New/P"]);
        expect(cloud()).toEqual(["New/", "New/P/", "New/P/two.md", "New/P/uno.md"]);
    });

    it("a folder moved up and down the hierarchy on both devices in turn", async () => {
        const { make, sync, syncAll, files, folders, cloud } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("x/y/z/n.md", "n");
        await syncAll([a, b]);
        expect(await a.userRenameFolder("x/y/z", "z")).toBe(true);
        await sync(a);
        await sync(b);
        expect(await b.userRenameFolder("z", "x/z")).toBe(true);
        await syncAll([a, b]);
        expect(files(a)).toEqual({ "x/z/n.md": "n" });
        expect(files(b)).toEqual({ "x/z/n.md": "n" });
        expect(folders(a)).toEqual(["x", "x/y", "x/z"]);
        expect(folders(b)).toEqual(["x", "x/y", "x/z"]);
        expect(cloud()).toEqual(["x/", "x/y/", "x/z/", "x/z/n.md"]);
    });

    it("a folder tree deleted on one device goes everywhere", async () => {
        const { make, syncAll, cloud, files, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("T/one.md", "one");
        await a.userCreate("T/s/two.md", "two");
        await a.ops.createFolder("T/s/empty");
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, b]);
        await b.ops.rmdir("T", true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md"]);
        expect(files(a)).toEqual({ "Keep.md": "keep" });
        expect(folders(a)).toEqual([]);
        expect(folders(b)).toEqual([]);
    });

    it("a device joining later gets the empty folders", async () => {
        const { make, syncAll, folders } = await setup();
        const a = await make("A");
        await a.ops.createFolder("Empty");
        await a.ops.createFolder("Box");
        await a.ops.createFolder("Box/inner");
        await a.userCreate("Box/n.md", "n");
        await syncAll([a]);
        const c = await make("C");
        await syncAll([a, c]);
        expect(folders(c)).toEqual(["Box", "Box/inner", "Empty"]);
    });

    it("a failed tree listing after a new change-feed cursor is tried again", async () => {
        const { make, sync, syncAll, folders } = await setup();
        const a = await make("A");
        let failListing = false;
        const b = await make("B", (adapter) => {
            const list = adapter.listFolders!.bind(adapter);
            adapter.listFolders = async () => {
                if (failListing) throw new Error("network down (test)");
                return list();
            };
        });
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, b]);
        await a.ops.createFolder("Made");
        await sync(a);
        // The feed restarts on B (vault folder replaced, cursor lost): changes before
        // the new cursor come only from the tree listing, which fails this time
        (b as unknown as { ctx: { startPageToken: string | null } }).ctx.startPageToken = null;
        failListing = true;
        await vi.advanceTimersByTimeAsync(50);
        await drive(b.startSync("manual-sync"), 600_000);
        failListing = false;
        expect(folders(b)).toEqual([]);
        await sync(b);
        expect(folders(b)).toEqual(["Made"]);
    });

    it("a folder inside one this device leaves out is not taken for one deleted here", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Pictures.png");
        await a.ops.createFolder("Pictures.png/Empty");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Pictures.png", "Pictures.png/Empty"]);
        // B leaves images and media out: "Pictures.png" is left out by its name,
        // "Pictures.png/Empty" alone is not
        b.settings.syncImagesAndMedia = false;
        // Not taken for a folder deleted here (only the push's check that the folder
        // still exists kept it in the cloud)
        const sc = (b as unknown as { ctx: Parameters<typeof scanLocalFolders>[0] }).ctx;
        expect(await scanLocalFolders(sc)).toEqual({ added: [], missing: [] });
        await sync(b, true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "Pictures.png/", "Pictures.png/Empty/"]);
        expect(folders(a)).toEqual(["Pictures.png", "Pictures.png/Empty"]);
        expect(folders(b)).toEqual(["Pictures.png", "Pictures.png/Empty"]);
    });

    it("a folder first seen while left out here is made here once let in", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Pictures.png");
        await syncAll([a]);
        const b = await make("B", undefined, { settings: { syncImagesAndMedia: false } });
        await syncAll([a, b]);
        expect(folders(b)).toEqual([]);
        b.settings.syncImagesAndMedia = true;
        await sync(b, true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "Pictures.png/"]);
        expect(folders(a)).toEqual(["Pictures.png"]);
        expect(folders(b)).toEqual(["Pictures.png"]);
    });

    it("an empty folder renamed in letter case only follows on a case-insensitive disk", async () => {
        const { make, syncAll, cloud } = await setup();
        const a = await make("A");
        const b = await make("B", undefined, { fs: "macos" });
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Empty");
        await syncAll([a, b]);
        // The folders as the disk reports them (spelling as stored)
        expect((await b.userFolders()).sort()).toEqual(["Empty"]);
        expect(await a.userRenameFolder("Empty", "empty")).toBe(true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "empty/"]);
        expect((await b.userFolders()).sort()).toEqual(["empty"]);
    });

    it("a folder that left the cloud and could not be removed here is removed later", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Old");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Old"]);
        await a.ops.rmdir("Old", true);
        await sync(a);
        // The folder is busy on B once (another program has it open)
        const ops = b.ops as unknown as { rmdir: (p: string, r: boolean) => Promise<void> };
        const rmdir = ops.rmdir.bind(ops);
        let busy = true;
        ops.rmdir = async (p: string, r: boolean) => {
            if (busy && p === "Old") {
                busy = false;
                throw new Error("EBUSY (test)");
            }
            return rmdir(p, r);
        };
        await sync(b);
        expect(busy).toBe(false);
        expect(folders(b)).toEqual(["Old"]);
        await sync(b, true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md"]);
        expect(folders(a)).toEqual([]);
        expect(folders(b)).toEqual([]);
    });

    it("a folder made here while closed inside one deleted elsewhere is kept", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Box");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Box"]);
        // Made on B with no vault event (app closed); Box deleted on A meanwhile
        await b.vaultAdapter.mkdir("Box/New");
        await a.ops.rmdir("Box", true);
        await sync(a);
        // B starts: the pull (Box left the cloud) runs before the scan finds Box/New
        await sync(b, true);
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Box", "Box/New"]);
        expect(cloud()).toEqual(["Box/", "Box/New/", "Keep.md"]);
        expect(folders(a)).toEqual(["Box", "Box/New"]);
    });

    it("two folders swapped through a temporary name keep their own subfolders", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("A");
        await a.ops.createFolder("A/InsideA");
        await a.ops.createFolder("B");
        await a.ops.createFolder("B/InsideB");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["A", "A/InsideA", "B", "B/InsideB"]);
        expect(await a.userRenameFolder("A", "T")).toBe(true);
        await sync(a);
        expect(await a.userRenameFolder("B", "A")).toBe(true);
        await sync(a);
        expect(await a.userRenameFolder("T", "B")).toBe(true);
        await sync(a);
        expect(cloud()).toEqual(["A/", "A/InsideB/", "B/", "B/InsideA/", "Keep.md"]);
        await syncAll([b, a]);
        expect(cloud()).toEqual(["A/", "A/InsideB/", "B/", "B/InsideA/", "Keep.md"]);
        expect(folders(b)).toEqual(["A", "A/InsideB", "B", "B/InsideA"]);
        expect(folders(a)).toEqual(["A", "A/InsideB", "B", "B/InsideA"]);
    });

    it("a note replaced by an empty folder of the same name arrives as the folder", async () => {
        const { make, sync, syncAll, cloud, folders, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("Box.md", "box");
        await syncAll([a, b]);
        await a.ops.remove("Box.md");
        await a.ops.createFolder("Box.md");
        await sync(a);
        await sync(b);
        await sync(b, true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Box.md/", "Keep.md"]);
        expect(files(b)).toEqual({ "Keep.md": "keep" });
        expect(folders(b)).toEqual(["Box.md"]);
    });

    it("a subfolder made in a folder deleted meanwhile on another device stays", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("T");
        await a.ops.createFolder("T/Old");
        await syncAll([a, b]);
        await a.ops.rmdir("T", true);
        await b.ops.createFolder("T/New");
        await sync(b);
        await sync(a);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "T/", "T/New/"]);
        expect(folders(a)).toEqual(["T", "T/New"]);
        expect(folders(b)).toEqual(["T", "T/New"]);
    });

    it("a note added in a subfolder of a folder deleted meanwhile on another device stays (with both folders)", async () => {
        // External audit 2026-12-08 (C-01): the parent was said to be removed after the
        // subfolder was declined. The parent's listing covers the subfolders too.
        const { make, sync, syncAll, cloud, files } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("P/top.md", "top");
        await a.userCreate("P/S/one.md", "one");
        await syncAll([a, b]);
        await a.ops.rmdir("P", true);
        await b.userCreate("P/S/two.md", "two on B");
        await sync(b);
        await sync(a);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "P/", "P/S/", "P/S/two.md"]);
        expect(files(a)).toEqual({ "Keep.md": "keep", "P/S/two.md": "two on B" });
        expect(files(b)).toEqual({ "Keep.md": "keep", "P/S/two.md": "two on B" });
    });

    it("a folder moved into a folder deleted meanwhile on another device stays", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("T");
        await a.ops.createFolder("T/Old");
        await a.ops.createFolder("U");
        await syncAll([a, b]);
        await a.ops.rmdir("T", true);
        expect(await b.userRenameFolder("U", "T/U")).toBe(true);
        await sync(b);
        await sync(a);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "T/", "T/U/"]);
        expect(folders(a)).toEqual(["T", "T/U"]);
        expect(folders(b)).toEqual(["T", "T/U"]);
    });

    it("a folder deleted here while closed, holding files left out here, stays in the cloud", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B", undefined, { settings: { exclusionPatterns: "T/Excluded/**" } });
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("T/Excluded/x.md", "left out on B");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["T"]);
        // Deleted on B with no vault event (app closed): the scan finds T missing
        await b.vaultAdapter.remove("T");
        // Marked as a folder deleted here: the push's listing of the cloud folder
        // keeps it (it holds a file B did not delete)
        const sc = (b as unknown as { ctx: Parameters<typeof scanVaultChanges>[0] & { deletedFolders: Set<string> } }).ctx;
        await scanVaultChanges(sc);
        expect([...sc.deletedFolders]).toEqual(["T"]);
        await sync(b, true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "T/", "T/Excluded/", "T/Excluded/x.md"]);
        expect(await a.read("T/Excluded/x.md")).toBe("left out on B");
    });

    it("a folder holding files left out here, moved into one then deleted, stays in the cloud", async () => {
        const { make, sync, syncAll, cloud } = await setup();
        const a = await make("A");
        const b = await make("B", undefined, { settings: { exclusionPatterns: "X/Excluded/**" } });
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("X/n.md", "synced");
        await a.userCreate("X/Excluded/x.md", "left out on B");
        await a.ops.createFolder("F");
        await syncAll([a, b]);
        await b.ops.rename("X", "F/X");
        await b.ops.rmdir("F", true);
        await sync(b);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "X/", "X/Excluded/", "X/Excluded/x.md"]);
        expect(await a.read("X/Excluded/x.md")).toBe("left out on B");
        expect(await a.read("X/n.md")).toBe(null);
    });

    it("a new note uploaded into a folder right before another device removes it is kept", async () => {
        const { make, sync, syncAll, cloud } = await setup();
        const a = await make("A");
        const c = await make("C");
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("F/old.md", "old");
        await syncAll([a, c]);
        await a.ops.rmdir("F", true);
        await c.userCreate("F/new.md", "new on C");
        // C's upload lands after A's last check of F and before A removes it
        const adapter = (a as unknown as { ctx: { adapter: { deleteFile(id: string): Promise<void> } } }).ctx.adapter;
        const real = adapter.deleteFile.bind(adapter);
        let raced = false;
        adapter.deleteFile = async (id: string) => {
            if (!raced) {
                raced = true;
                await sync(c);
            }
            return real(id);
        };
        await sync(a);
        expect(raced).toBe(true);
        adapter.deleteFile = real;
        await syncAll([a, c]);
        // C waits for a deletion mark from A (there is none: A never knew the note)
        expect(await c.read("F/new.md")).toBe("new on C");
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60 * 1000 });
        await syncAll([a, c]);
        await syncAll([a, c]);
        expect(cloud()).toEqual(["F/", "F/new.md", "Keep.md"]);
        expect(await c.read("F/new.md")).toBe("new on C");
        expect(await a.read("F/new.md")).toBe("new on C");
    });

    it("an empty folder deleted while its creation is pushed is not made again", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, b]);
        await a.ops.createFolder("Brief");
        const adapter = (a as unknown as { ctx: { adapter: { ensureFoldersExist(p: string[]): Promise<unknown> } } }).ctx.adapter;
        const real = adapter.ensureFoldersExist.bind(adapter);
        adapter.ensureFoldersExist = async (paths: string[]) => {
            const ids = await real(paths);
            // Deleted by the user right after the folder reached the cloud (its event
            // still on its way: here the full scan finds it missing)
            if (paths.includes("Brief")) await a.vaultAdapter.remove("Brief");
            return ids;
        };
        await sync(a);
        adapter.ensureFoldersExist = real;
        expect(folders(a)).toEqual([]);
        await sync(a, true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md"]);
        expect(folders(a)).toEqual([]);
        expect(folders(b)).toEqual([]);
    });

    it("a folder renamed here keeps its name when another device deleted its last note", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("Box/n.md", "n");
        await syncAll([a, b]);
        await a.ops.rename("Box", "Crate");
        await b.userDelete("Box/n.md");
        await sync(b);
        await sync(a);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Crate/", "Keep.md"]);
        expect(folders(a)).toEqual(["Crate"]);
        expect(folders(b)).toEqual(["Crate"]);
    });

    it("a folder made by another device where this one moved a folder away is made here", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Box");
        await syncAll([a, b]);
        // B moves Box away, then makes a new Box (pushed); A moves Box away too
        await b.ops.rename("Box", "Crate");
        await b.ops.createFolder("Box");
        await sync(b);
        await a.ops.rename("Box", "Crate");
        await sync(a);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Box/", "Crate/", "Keep.md"]);
        expect(folders(a)).toEqual(["Box", "Crate"]);
        expect(folders(b)).toEqual(["Box", "Crate"]);
    });

    it("a folder deleted right after its notes were moved out goes from the cloud", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("Box/n.md", "n");
        await syncAll([a, b]);
        await a.ops.rename("Box/n.md", "n.md");
        await a.ops.rmdir("Box", true);
        // The move fails once (network): the folder still holds the note at its check
        const adapter = (a as unknown as { ctx: { adapter: { moveFile(...x: unknown[]): Promise<unknown> } } }).ctx.adapter;
        const real = adapter.moveFile.bind(adapter);
        let failed = false;
        adapter.moveFile = async (...x: unknown[]) => {
            if (!failed) {
                failed = true;
                throw new Error("simulated network error");
            }
            return real(...x);
        };
        // Without a full scan (no later finding of the folder missing here)
        await sync(a);
        adapter.moveFile = real;
        expect(failed).toBe(true);
        await sync(a);
        await sync(a);
        expect(cloud()).toEqual(["Keep.md", "n.md"]);
        await syncAll([a, b]);
        expect(folders(a)).toEqual([]);
        expect(folders(b)).toEqual([]);
        expect(await b.read("n.md")).toBe("n");
    });

    it("a folder renamed here does not take the new folder another device made at its old name", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.userCreate("U/old.md", "old");
        await syncAll([a, b]);
        await a.ops.rename("U", "V");
        await b.ops.rmdir("U", true);
        await sync(b);
        await b.userCreate("U/new.md", "new on B");
        await sync(b);
        await sync(a);
        await syncAll([a, b]);
        expect(cloud()).toContain("U/new.md");
        expect(cloud()).not.toContain("V/new.md");
        expect(await a.read("U/new.md")).toBe("new on B");
        expect(await b.read("U/new.md")).toBe("new on B");
        expect(folders(a)).toEqual(folders(b));
    });

    it("a subfolder made after this device's pull keeps the folder it deletes", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("T");
        await syncAll([a, b]);
        await a.ops.rmdir("T", true);
        await b.ops.createFolder("T/New");
        // B's upload lands after A's pull, right before A's push checks T
        const adapter = (a as unknown as { ctx: { adapter: { getFileMetadata(p: string): Promise<unknown> } } }).ctx.adapter;
        const real = adapter.getFileMetadata.bind(adapter);
        let raced = false;
        adapter.getFileMetadata = async (p: string) => {
            if (p === "T" && !raced) {
                raced = true;
                await sync(b);
            }
            return real(p);
        };
        await sync(a);
        adapter.getFileMetadata = real;
        expect(raced).toBe(true);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Keep.md", "T/", "T/New/"]);
        expect(folders(a)).toEqual(["T", "T/New"]);
        expect(folders(b)).toEqual(["T", "T/New"]);
    });

    it("a folder renamed right after a pull followed a move out of it leaves nothing behind", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("archive");
        await a.ops.createFolder("archive/box");
        await a.ops.createFolder("notes");
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["archive", "archive/box", "notes"]);
        await b.ops.rename("archive/box", "notes/box");
        await a.userEdit("Keep.md", "keep 2");
        // B's move lands during A's push: only A's confirmation pull follows it
        const adapter = (a as unknown as { ctx: { adapter: { uploadFile(...x: unknown[]): Promise<unknown> } } }).ctx.adapter;
        const real = adapter.uploadFile.bind(adapter);
        let raced = false;
        adapter.uploadFile = async (...x: unknown[]) => {
            if (!raced) {
                raced = true;
                await sync(b);
            }
            return real(...x);
        };
        await sync(a);
        adapter.uploadFile = real;
        expect(raced).toBe(true);
        await a.ops.rename("archive", "Archive 2");
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Archive 2/", "Keep.md", "notes/", "notes/box/"]);
        expect(folders(a)).toEqual(["Archive 2", "notes", "notes/box"]);
        expect(folders(b)).toEqual(["Archive 2", "notes", "notes/box"]);
    });

    it("a folder deleted elsewhere inside a folder renamed here is gone from the renamed one", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const c = await make("C");
        await a.ops.createFolder("T");
        await a.ops.createFolder("T/deep");
        await a.userCreate("T/Keep.md", "keep");
        await syncAll([a, c]);
        expect(folders(c)).toEqual(["T", "T/deep"]);
        await c.ops.rename("T", "M");
        await a.ops.rmdir("T/deep", true);
        await sync(a);
        await syncAll([c, a]);
        expect(cloud()).toEqual(["M/", "M/Keep.md"]);
        expect(folders(a)).toEqual(["M"]);
        expect(folders(c)).toEqual(["M"]);
    });

    it("a folder made elsewhere inside a folder renamed here is made in the renamed one", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("notes/sub/Keep.md", "keep");
        await syncAll([a, b]);
        await a.ops.rename("notes/sub", "notes/moved");
        await b.ops.createFolder("notes/sub/deep");
        await sync(b);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["notes/", "notes/moved/", "notes/moved/Keep.md", "notes/moved/deep/"]);
        expect(folders(a)).toEqual(["notes", "notes/moved", "notes/moved/deep"]);
        expect(folders(b)).toEqual(["notes", "notes/moved", "notes/moved/deep"]);
    });

    it("a note pulled again after its folder was renamed here goes into the renamed folder", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const c = await make("C");
        await a.userCreate("notes/sub/Keep.md", "keep");
        await syncAll([a, c]);
        await a.userCreate("notes/sub/New.md", "new");
        await sync(a);
        const adapter = (c as unknown as { ctx: { adapter: { downloadFile(id: string, ...x: unknown[]): Promise<ArrayBuffer> } } }).ctx.adapter;
        const real = adapter.downloadFile.bind(adapter);
        const newId = (await (c as unknown as { ctx: { adapter: { getFileMetadata(p: string): Promise<{ id: string } | null> } } }).ctx.adapter.getFileMetadata("notes/sub/New.md"))!.id;
        let failed = 0;
        adapter.downloadFile = async (id: string, ...x: unknown[]) => {
            if (id === newId && failed < 2) {
                failed++;
                throw new Error("download failed");
            }
            return real(id, ...x);
        };
        await sync(c);
        await c.ops.rename("notes/sub", "notes/moved");
        await sync(c);
        adapter.downloadFile = real;
        expect(failed).toBe(2);
        await syncAll([c, a]);
        expect(cloud()).toEqual(["notes/", "notes/moved/", "notes/moved/Keep.md", "notes/moved/New.md"]);
        expect(folders(c)).toEqual(["notes", "notes/moved"]);
        expect(folders(a)).toEqual(["notes", "notes/moved"]);
        expect(Object.keys(c.userFiles()).sort()).toEqual(["notes/moved/Keep.md", "notes/moved/New.md"]);
    });

    it("an edit downloaded while its folder is renamed here is pulled later", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await b.userCreate("notes/sub/X.md", "one");
        await syncAll([b, a]);
        const ad = (a as unknown as { ctx: { adapter: { getFileMetadata(p: string): Promise<{ id: string } | null>; uploadFile(...x: unknown[]): Promise<unknown>; downloadFile(id: string, ...x: unknown[]): Promise<ArrayBuffer> } } }).ctx.adapter;
        const xId = (await ad.getFileMetadata("notes/sub/X.md"))!.id;
        const upload = ad.uploadFile.bind(ad);
        const download = ad.downloadFile.bind(ad);
        // B's edit lands during A's push: A's index upload carries B's entry of it,
        // the confirmation pull downloads it, and A renames the folder meanwhile
        let edited = false;
        let renamed = false;
        ad.uploadFile = async (...x: unknown[]) => {
            if (!edited && x[0] === "Other.md") {
                edited = true;
                await b.userEdit("notes/sub/X.md", "two");
                await sync(b);
            }
            return upload(...x);
        };
        ad.downloadFile = async (id: string, ...x: unknown[]) => {
            const got = await download(id, ...x);
            if (id === xId && !renamed) {
                renamed = true;
                await a.ops.rename("notes/sub", "notes/moved");
                await new Promise((r) => setTimeout(r, 0));
            }
            return got;
        };
        await a.userCreate("Other.md", "other");
        await sync(a);
        ad.uploadFile = upload;
        ad.downloadFile = download;
        expect(edited && renamed).toBe(true);
        await syncAll([a, b]);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["Other.md", "notes/", "notes/moved/", "notes/moved/X.md"]);
        expect(folders(a)).toEqual(["notes", "notes/moved"]);
        expect(a.userFiles()["notes/moved/X.md"]).toBe(b.userFiles()["notes/moved/X.md"]);
        expect(a.userFiles()["notes/moved/X.md"]).toContain("two");
    });

    it("a new folder renamed and back before its first push is still pushed", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, b]);
        await a.ops.createFolder("Empty");
        await a.ops.rename("Empty", "Temporary");
        await a.ops.rename("Temporary", "Empty");
        await sync(a);
        expect(cloud()).toEqual(["Empty/", "Keep.md"]);
        await syncAll([a, b]);
        expect(folders(b)).toEqual(["Empty"]);
    });

    it("a folder moved out of a folder renamed before is moved with its folders", async () => {
        const { make, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("P");
        await a.ops.createFolder("P/Child");
        await a.ops.createFolder("P/Child/Empty");
        await syncAll([a, b]);
        const ad = (a as unknown as { ctx: { adapter: { getFileMetadata(p: string): Promise<{ id: string } | null> } } }).ctx.adapter;
        const child = (await ad.getFileMetadata("P/Child"))!.id;
        const empty = (await ad.getFileMetadata("P/Child/Empty"))!.id;
        await a.ops.rename("P", "LongDestination");
        await a.ops.rename("LongDestination/Child", "C");
        await syncAll([a, b]);
        expect(cloud()).toEqual(["C/", "C/Empty/", "LongDestination/"]);
        // The same cloud folders, moved (not made anew and the old ones deleted)
        expect((await ad.getFileMetadata("C"))?.id).toBe(child);
        expect((await ad.getFileMetadata("C/Empty"))?.id).toBe(empty);
        expect(folders(a)).toEqual(["C", "C/Empty", "LongDestination"]);
        expect(folders(b)).toEqual(["C", "C/Empty", "LongDestination"]);
    });

    it("a folder whose move out failed is not removed with the folder deleted after", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("P");
        await a.ops.createFolder("P/Child");
        await a.ops.createFolder("P/Child/Empty");
        await syncAll([a, b]);
        const ad = (a as unknown as { ctx: { adapter: { getFileMetadata(p: string): Promise<{ id: string } | null>; moveFile(...x: unknown[]): Promise<unknown> } } }).ctx.adapter;
        const child = (await ad.getFileMetadata("P/Child"))!.id;
        const empty = (await ad.getFileMetadata("P/Child/Empty"))!.id;
        await a.ops.rename("P/Child", "C");
        await a.ops.rmdir("P", true);
        const move = ad.moveFile.bind(ad);
        let failed = false;
        ad.moveFile = async (...x: unknown[]) => {
            if (!failed && x[0] === child) {
                failed = true;
                throw new Error("move failed");
            }
            return move(...x);
        };
        await sync(a);
        ad.moveFile = move;
        expect(failed).toBe(true);
        await syncAll([a, b]);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["C/", "C/Empty/"]);
        expect((await ad.getFileMetadata("C"))?.id).toBe(child);
        expect((await ad.getFileMetadata("C/Empty"))?.id).toBe(empty);
        expect(folders(a)).toEqual(["C", "C/Empty"]);
        expect(folders(b)).toEqual(["C", "C/Empty"]);
    });

    it("a note deleted elsewhere is deleted here when its folder was renamed during the pull", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await b.userCreate("notes/sub/X.md", "x");
        await b.userCreate("notes/sub/Y.md", "y");
        await syncAll([b, a]);
        await b.userEdit("notes/sub/Y.md", "y2");
        await b.userDelete("notes/sub/X.md");
        await sync(b);
        const ctx = (a as unknown as { ctx: { settings: { concurrency: number }; adapter: { getFileMetadata(p: string): Promise<{ id: string } | null>; downloadFile(id: string, ...x: unknown[]): Promise<ArrayBuffer> } } }).ctx;
        ctx.settings.concurrency = 1;
        const yId = (await ctx.adapter.getFileMetadata("notes/sub/Y.md"))!.id;
        const download = ctx.adapter.downloadFile.bind(ctx.adapter);
        let renamed = false;
        ctx.adapter.downloadFile = async (id: string, ...x: unknown[]) => {
            if (id === yId && !renamed) {
                renamed = true;
                await a.ops.rename("notes/sub", "notes/moved");
                await new Promise((r) => setTimeout(r, 0));
            }
            return download(id, ...x);
        };
        await sync(a);
        ctx.adapter.downloadFile = download;
        expect(renamed).toBe(true);
        await syncAll([a, b]);
        await syncAll([a, b]);
        expect(cloud()).toEqual(["notes/", "notes/moved/", "notes/moved/Y.md"]);
        expect(Object.keys(a.userFiles()).sort()).toEqual(["notes/moved/Y.md"]);
        expect(folders(a)).toEqual(["notes", "notes/moved"]);
    });

    it("one folder moved on two devices keeps its folders where the later move put it", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const c = await make("C");
        await a.ops.createFolder("notes");
        await a.ops.createFolder("notes/sub");
        await a.ops.createFolder("notes/sub/deep");
        await syncAll([a, c]);
        await c.ops.rename("notes/sub", "notes/moved");
        await a.ops.createFolder("archive");
        await a.ops.rename("notes/sub", "archive/sub");
        await sync(a);
        await syncAll([c, a]);
        await syncAll([c, a]);
        expect(cloud()).toEqual(["archive/", "notes/", "notes/moved/", "notes/moved/deep/"]);
        expect(folders(c)).toEqual(["archive", "notes", "notes/moved", "notes/moved/deep"]);
        expect(folders(a)).toEqual(["archive", "notes", "notes/moved", "notes/moved/deep"]);
    });

    it("a folder renamed onto a folder made elsewhere meanwhile joins it and leaves nothing behind", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Archive 2/X.md", "x");
        await syncAll([a, b]);
        await a.userCreate("archive/Y.md", "y");
        await sync(a);
        await b.ops.rename("Archive 2", "archive");
        // Ordinary syncs (no full scan, which finds the leftover later): gone by then
        for (let i = 0; i < 3; i++) {
            await sync(b);
            await sync(a);
        }
        expect(cloud()).toEqual(["archive/", "archive/X.md", "archive/Y.md"]);
        await syncAll([b, a]);
        expect(cloud()).toEqual(["archive/", "archive/X.md", "archive/Y.md"]);
        expect(folders(a)).toEqual(["archive"]);
        expect(folders(b)).toEqual(["archive"]);
    });

    it("a note deleted while its merged version uploads is deleted everywhere", async () => {
        const { make, sync, syncAll, cloud } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("notes/sub/X.md", "line 1\nline 2\nline 3\n");
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, b]);
        await a.userEdit("notes/sub/X.md", "line 1 A\nline 2\nline 3\n");
        const ad = (a as unknown as { ctx: { adapter: { getChanges(...x: unknown[]): Promise<unknown>; uploadFile(...x: unknown[]): Promise<unknown> } } }).ctx.adapter;
        const changes = ad.getChanges.bind(ad);
        const upload = ad.uploadFile.bind(ad);
        let editedElsewhere = false;
        let uploads = 0;
        let deleted = false;
        // B's edit lands right after A read the change feed: A's push finds it and merges
        ad.getChanges = async (...x: unknown[]) => {
            const got = await changes(...x);
            if (!editedElsewhere) {
                editedElsewhere = true;
                await b.userEdit("notes/sub/X.md", "line 1\nline 2\nline 3 B\n");
                await sync(b);
            }
            return got;
        };
        ad.uploadFile = async (...x: unknown[]) => {
            const got = await upload(...x);
            if (x[0] === "notes/sub/X.md" && ++uploads === 1) {
                await a.userDelete("notes/sub/X.md");
                deleted = true;
                await new Promise((r) => setTimeout(r, 0));
            }
            return got;
        };
        await sync(a);
        ad.getChanges = changes;
        ad.uploadFile = upload;
        expect(editedElsewhere && deleted).toBe(true);
        for (let i = 0; i < 3; i++) {
            await sync(a);
            await sync(b);
        }
        expect(cloud()).toEqual(["Keep.md", "notes/", "notes/sub/"]);
        expect(Object.keys(a.userFiles())).toEqual(["Keep.md"]);
        expect(Object.keys(b.userFiles())).toEqual(["Keep.md"]);
    });

    it("new folders renamed while their first push runs are all pushed", async () => {
        const { make, sync, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await b.userCreate("Keep.md", "keep");
        await sync(b);
        await sync(a);
        await b.ops.createFolder("archive");
        await b.ops.createFolder("archive/box");
        await b.ops.createFolder("archive/box/inner");
        const ad = (b as unknown as { ctx: { adapter: { getChanges(...x: unknown[]): Promise<unknown> } } }).ctx.adapter;
        const changes = ad.getChanges.bind(ad);
        let renamed = false;
        ad.getChanges = async (...x: unknown[]) => {
            if (!renamed) {
                renamed = true;
                await b.ops.rename("archive", "Archive 2");
            }
            return changes(...x);
        };
        await sync(b);
        ad.getChanges = changes;
        expect(renamed).toBe(true);
        // Ordinary syncs only (a full scan finds them later)
        for (let i = 0; i < 3; i++) {
            await sync(b);
            await sync(a);
        }
        expect(cloud()).toEqual(["Archive 2/", "Archive 2/box/", "Archive 2/box/inner/", "Keep.md"]);
        expect(folders(a)).toEqual(["Archive 2", "Archive 2/box", "Archive 2/box/inner"]);
    });

    it("a new folder renamed back after its creation's response was lost leaves nothing behind", async () => {
        const { make, sync, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await sync(a);
        await sync(b);
        await a.ops.createFolder("sub");
        await a.ops.rename("sub", "moved");
        const ad = (a as unknown as { ctx: { adapter: { ensureFoldersExist(p: string[], ...x: unknown[]): Promise<unknown> } } }).ctx.adapter;
        const ensure = ad.ensureFoldersExist.bind(ad);
        let lost = false;
        ad.ensureFoldersExist = async (p: string[], ...x: unknown[]) => {
            const got = await ensure(p, ...x);
            if (!lost && p.includes("moved")) {
                lost = true;
                throw new Error("response lost");
            }
            return got;
        };
        await sync(a);
        ad.ensureFoldersExist = ensure;
        expect(lost).toBe(true);
        await a.ops.rename("moved", "sub");
        for (let i = 0; i < 3; i++) {
            await sync(a);
            await sync(b);
        }
        expect(cloud()).toEqual(["Keep.md", "sub/"]);
        expect(folders(b)).toEqual(["sub"]);
    });

    it("a folder under a name Windows cannot store does not stop the sync there", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const w = await make("W", undefined, { fs: "windows" });
        await a.userCreate("Keep.md", "keep");
        await syncAll([a, w]);
        await a.ops.createFolder("Research:2026");
        await a.ops.createFolder("Research:2026/inner");
        await a.ops.createFolder("AUX");
        await a.userEdit("Keep.md", "keep 2");
        await sync(a);
        await syncAll([w, a]);
        expect(w.userFiles()["Keep.md"]).toBe("keep 2");
        expect(folders(w)).toEqual([]);
        expect(cloud()).toEqual(["AUX/", "Keep.md", "Research:2026/", "Research:2026/inner/"]);
        await a.userEdit("Keep.md", "keep 3");
        await syncAll([a, w]);
        expect(w.userFiles()["Keep.md"]).toBe("keep 3");
        expect(cloud()).toEqual(["AUX/", "Keep.md", "Research:2026/", "Research:2026/inner/"]);
    });

    it("folders moved out of moved folders three deep keep their cloud folders", async () => {
        const { make, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("P");
        await a.ops.createFolder("P/Child");
        await a.ops.createFolder("P/Child/Inner");
        await a.ops.createFolder("P/Child/Inner/Empty");
        await syncAll([a, b]);
        const ad = (a as unknown as { ctx: { adapter: { getFileMetadata(p: string): Promise<{ id: string } | null> } } }).ctx.adapter;
        const inner = (await ad.getFileMetadata("P/Child/Inner"))!.id;
        const empty = (await ad.getFileMetadata("P/Child/Inner/Empty"))!.id;
        await a.ops.rename("P", "LongDestination");
        await a.ops.rename("LongDestination/Child", "LongChild");
        await a.ops.rename("LongChild/Inner", "I");
        await syncAll([a, b]);
        expect(cloud()).toEqual(["I/", "I/Empty/", "LongChild/", "LongDestination/"]);
        expect((await ad.getFileMetadata("I"))?.id).toBe(inner);
        expect((await ad.getFileMetadata("I/Empty"))?.id).toBe(empty);
        expect(folders(b)).toEqual(["I", "I/Empty", "LongChild", "LongDestination"]);
    });

    it("an empty folder inside a folder renamed onto one made elsewhere joins it too", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("Source");
        await a.ops.createFolder("Source/Empty");
        await a.userCreate("Source/X.md", "x");
        await syncAll([a, b]);
        await a.userCreate("Target/Y.md", "y");
        await sync(a);
        await b.ops.rename("Source", "Target");
        for (let i = 0; i < 3; i++) {
            await sync(b);
            await sync(a);
        }
        expect(cloud()).toEqual(["Target/", "Target/Empty/", "Target/X.md", "Target/Y.md"]);
        expect(folders(a)).toEqual(["Target", "Target/Empty"]);
        await syncAll([b, a]);
        expect(folders(b)).toEqual(["Target", "Target/Empty"]);
    });

    it("folders renamed where images and media are left out follow without a full scan", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B", undefined, { settings: { syncImagesAndMedia: false } });
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Empty");
        await a.ops.createFolder("Notes/Inner");
        await a.userCreate("Notes/N.md", "n");
        await a.userCreate("Pics/P.md", "p");
        await a.userCreate("Pics/photo.png", "png");
        await syncAll([a, b]);
        await b.ops.rename("Empty", "Renamed");
        await b.ops.rename("Notes", "Moved");
        await b.ops.rename("Pics", "Album");
        for (let i = 0; i < 3; i++) {
            await sync(b);
            await sync(a);
        }
        // The image B leaves out keeps its folder; the rest follows
        expect(cloud()).toEqual([
            "Album/", "Album/P.md", "Keep.md", "Moved/", "Moved/Inner/", "Moved/N.md", "Pics/", "Pics/photo.png", "Renamed/",
        ]);
        expect(folders(a)).toEqual(["Album", "Moved", "Moved/Inner", "Pics", "Renamed"]);
    });

    it("a folder renamed after images and media were turned off keeps its image in the cloud", async () => {
        const { make, sync, syncAll, cloud } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Pics/P.md", "p");
        await a.userCreate("Pics/photo.png", "png");
        await syncAll([a, b]);
        // The image stays in B's index: missing there, it is not deleted there
        b.settings.syncImagesAndMedia = false;
        await sync(b, true);
        await b.ops.rename("Pics", "Album");
        for (let i = 0; i < 3; i++) {
            await sync(b);
            await sync(a);
        }
        expect(cloud()).toEqual(["Album/", "Album/P.md", "Pics/", "Pics/photo.png"]);
    });

    it("folders deleted where images and media are left out go from the cloud unless an image is inside", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B", undefined, { settings: { syncImagesAndMedia: false } });
        const c = await make("C");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("Empty");
        await a.ops.createFolder("Outer/Inner");
        await a.userCreate("Outer/N.md", "n");
        await a.userCreate("Pics/P.md", "p");
        await a.userCreate("Pics/photo.png", "png");
        await syncAll([a, b, c]);
        c.settings.syncImagesAndMedia = false;
        await sync(c, true);
        await b.ops.rmdir("Empty", true);
        await b.ops.rmdir("Outer", true);
        await b.ops.rmdir("Pics", true);
        for (let i = 0; i < 3; i++) {
            await sync(b);
            await sync(a);
        }
        expect(cloud()).toEqual(["Keep.md", "Pics/", "Pics/photo.png"]);
        // Kept in the cloud: here again too (not listed missing by every scan)
        expect(folders(b)).toEqual(["Pics"]);
        // C pulled the image before leaving images out: still in its index
        await c.ops.rmdir("Pics", true);
        for (let i = 0; i < 3; i++) {
            await sync(c);
            await sync(a);
        }
        expect(cloud()).toEqual(["Keep.md", "Pics/", "Pics/photo.png"]);
        expect(folders(a)).toEqual(["Pics"]);
    });

    it("a folder tree moved out of the vault and back brings its empty folders back", async () => {
        const { make, sync, syncAll, cloud, folders, moveOnDrive } = await setup();
        const a = await make("A");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("P");
        await a.ops.createFolder("P/Empty");
        await a.ops.createFolder("P/Empty/Deep");
        await syncAll([a]);
        await moveOnDrive("P", "ContractRoot");
        for (let i = 0; i < 2; i++) await sync(a);
        expect(folders(a)).toEqual([]);
        await moveOnDrive("P", "ContractVault");
        for (let i = 0; i < 2; i++) await sync(a);
        expect(cloud()).toEqual(["Keep.md", "P/", "P/Empty/", "P/Empty/Deep/"]);
        expect(folders(a)).toEqual(["P", "P/Empty", "P/Empty/Deep"]);
    });

    it("a folder deleted here that kept a note made elsewhere is here again once that note is deleted too", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.userCreate("Keep.md", "keep");
        await a.ops.createFolder("T");
        await syncAll([a, b]);
        // A adds a note B has not pulled yet; B deletes the folder: the cloud keeps it
        await a.userCreate("T/A.md", "a");
        await sync(a);
        const ops = b.ops as unknown as { rmdir: (p: string, r: boolean) => Promise<void> };
        await ops.rmdir("T", true);
        const ctx = (b as unknown as { ctx: { adapter: { getChanges: (...x: unknown[]) => Promise<unknown> } } }).ctx;
        const getChanges = ctx.adapter.getChanges.bind(ctx.adapter);
        ctx.adapter.getChanges = async () => ({ changes: [], newStartPageToken: undefined });
        await sync(b);
        ctx.adapter.getChanges = getChanges;
        // A deletes its note before B pulled it
        await a.ops.remove("T/A.md");
        for (let i = 0; i < 3; i++) {
            await sync(a);
            await sync(b);
        }
        expect(cloud()).toEqual(["Keep.md", "T/"]);
        expect(folders(b)).toEqual(["T"]);
    });

    it("a folder moved out of a folder renamed inside a renamed folder keeps its cloud folder", async () => {
        const { make, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("P");
        await a.ops.createFolder("P/Child");
        await a.ops.createFolder("P/Child/Inner");
        await a.ops.createFolder("P/Child/Inner/Empty");
        await syncAll([a, b]);
        const ad = (a as unknown as { ctx: { adapter: { getFileMetadata(p: string): Promise<{ id: string } | null> } } }).ctx.adapter;
        const inner = (await ad.getFileMetadata("P/Child/Inner"))!.id;
        await a.ops.rename("P", "LongDestination");
        await a.ops.rename("LongDestination/Child", "LongDestination/Renamed");
        await a.ops.rename("LongDestination/Renamed/Inner", "I");
        await syncAll([a, b]);
        expect(cloud()).toEqual(["I/", "I/Empty/", "LongDestination/", "LongDestination/Renamed/"]);
        expect((await ad.getFileMetadata("I"))?.id).toBe(inner);
        expect(folders(b)).toEqual(["I", "I/Empty", "LongDestination", "LongDestination/Renamed"]);
    });

    it("a folder deleted elsewhere inside a folder renamed inside a renamed folder is gone here", async () => {
        const { make, sync, syncAll, cloud, folders } = await setup();
        const a = await make("A");
        const b = await make("B");
        await a.ops.createFolder("P");
        await a.ops.createFolder("P/Child");
        await a.ops.createFolder("P/Child/Inner");
        await syncAll([a, b]);
        const ops = b.ops as unknown as { rmdir: (p: string, r: boolean) => Promise<void> };
        await ops.rmdir("P/Child/Inner", true);
        await sync(b);
        await a.ops.rename("P", "LongDestination");
        await a.ops.rename("LongDestination/Child", "LongDestination/Renamed");
        for (let i = 0; i < 3; i++) {
            await sync(a);
            await sync(b);
        }
        expect(cloud()).toEqual(["LongDestination/", "LongDestination/Renamed/"]);
        expect(folders(a)).toEqual(["LongDestination", "LongDestination/Renamed"]);
    });
});
