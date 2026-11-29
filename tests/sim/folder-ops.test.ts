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
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { setup } from "./drive-setup";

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
});
