import { describe, it, expect } from "vitest";
import { driveAdapterOnFakeServer, FakeDriveServer } from "../../helpers/fake-drive-server";

const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

/**
 * pass_criteria: a folder another device moved before the folder tree is listed
 * (the change feed starts anew, so the move is not listed there) is not used by
 * its old name afterwards: an upload to the old name goes into a folder there,
 * not into the moved one.
 */
describe("Drive folder tree listing", () => {
    it("forgets folder paths cached before the listing", async () => {
        const server = new FakeDriveServer();
        const { adapter: here } = driveAdapterOnFakeServer(server);
        const { adapter: other } = driveAdapterOnFakeServer(server);
        await here.uploadFile("notes/sub/a.md", bytes("a"), 1000);
        const sub = (await other.listFolders!()).find((f) => f.path === "notes/sub")!;
        await other.moveFile(sub.id, "moved", "notes");
        expect((await here.listFolders!()).map((f) => f.path).sort()).toEqual(["notes", "notes/moved"]);
        await here.uploadFile("notes/sub/b.md", bytes("b"), 1000);
        expect((await here.getFileMetadata("notes/sub/b.md"))?.path).toBe("notes/sub/b.md");
        expect(await here.getFileMetadata("notes/moved/b.md")).toBeNull();
        expect((await here.listFolders!()).map((f) => f.path).sort()).toEqual(["notes", "notes/moved", "notes/sub"]);
    });
});
