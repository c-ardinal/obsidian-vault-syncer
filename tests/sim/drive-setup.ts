/**
 * Two or more devices on the real Google Drive adapter against FakeDriveServer,
 * with helpers to read the vault as Drive and each device have it (folders too).
 * Shared by drive-folders.test.ts and folder-ops.test.ts.
 */
import { expect, vi } from "vitest";
import { SimDevice } from "./sim-device";
import { Rng } from "./rng";
import { drive } from "./simulation";
import { FakeDriveServer, driveAdapterOnFakeServer } from "../helpers/fake-drive-server";
import type { CloudAdapter } from "../../src/types/adapter";
import type { SyncManagerSettings } from "../../src/sync-manager";
import type { FsPersonality } from "./sim-vault";

export async function setup() {
    vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
        now: Date.UTC(2026, 0, 1),
    });
    const rng = new Rng(31);
    vi.spyOn(Math, "random").mockImplementation(() => rng.next());
    const server = new FakeDriveServer();
    const make = async (
        name: string,
        tamper?: (adapter: CloudAdapter) => void,
        opts: { fs?: FsPersonality; settings?: Partial<SyncManagerSettings> } = {},
    ) => {
        const devRng = rng.fork(name.charCodeAt(0));
        const { adapter } = driveAdapterOnFakeServer(server);
        tamper?.(adapter as unknown as CloudAdapter);
        const dev: SimDevice = new SimDevice({
            name,
            fs: opts.fs ?? "linux",
            settings: opts.settings,
            rng: devRng,
            maxEventDelayMs: 0,
            clockSkewMs: 0,
            // SIMLOG=1 prints every device log line (for a failing case)
            log: (d: string, m: string) => process.env.SIMLOG && console.log(`[${d}] ${m}`),
            cloudView: () => adapter as unknown as CloudAdapter,
        });
        await dev.init();
        return dev;
    };
    /** One sync after the vault events so far were delivered (like the file watcher) */
    const sync = async (dev: SimDevice, scan = false) => {
        await vi.advanceTimersByTimeAsync(50);
        expect(await drive(dev.startSync("manual-sync", scan), 600_000)).toBe("ok");
        expect(await drive(dev.transfersSettled(), 600_000)).toBe("ok");
    };
    const syncAll = async (devs: SimDevice[], rounds = 2) => {
        for (let i = 0; i < rounds; i++) for (const d of devs) await sync(d);
        for (const d of devs) await sync(d, true);
    };
    /** The vault as Drive has it: user paths, folders end in "/" (duplicates listed twice) */
    const cloud = (): string[] => {
        const items = [
            ...(
                server as unknown as {
                    items: Map<string, { id: string; name: string; parents: string[]; mimeType: string }>;
                }
            ).items.values(),
        ];
        const pathOf = (it: (typeof items)[number]): string => {
            const parent = items.find((x) => x.id === it.parents[0]);
            return parent ? `${pathOf(parent)}/${it.name}` : it.name;
        };
        return items
            .map(
                (it) =>
                    pathOf(it).replace(/^ContractRoot\/ContractVault\/?/, "") +
                    (it.mimeType.endsWith("folder") ? "/" : ""),
            )
            .filter((p) => p && p !== "/" && !p.startsWith(".obsidian") && !p.startsWith("ContractRoot"))
            .sort();
    };
    const cloudFiles = () => cloud().filter((p) => !p.endsWith("/"));
    const files = (d: SimDevice) => d.userFiles();
    const folders = (d: SimDevice): string[] =>
        [...(d.vaultAdapter as unknown as { folders: Set<string> }).folders]
            .filter((f) => !f.startsWith(".obsidian"))
            .sort();
    /** A folder renamed by a client that touches nothing else (Drive reports the folder only) */
    const renameOnDrive = async (name: string, to: string) => {
        const api = (method: string, path: string, body?: unknown) =>
            server.fetch(`https://www.googleapis.com${path}`, {
                method,
                headers: { "Content-Type": "application/json" },
                body: body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body)),
            });
        const q = encodeURIComponent(`name = '${name}' and trashed = false`);
        const found = (await (await api("GET", `/drive/v3/files?q=${q}&fields=files(id)`)).json()) as { files: { id: string }[] };
        expect(found.files).toHaveLength(1);
        expect((await api("PATCH", `/drive/v3/files/${found.files[0].id}`, { name: to })).status).toBe(200);
    };
    /** A folder moved to another parent folder by a client that touches nothing else */
    const moveOnDrive = async (name: string, toParent: string) => {
        const items = [...(server as unknown as { items: Map<string, { id: string; name: string; parents: string[] }> }).items.values()];
        const [item] = items.filter((x) => x.name === name);
        const [parent] = items.filter((x) => x.name === toParent);
        const res = await server.fetch(
            `https://www.googleapis.com/drive/v3/files/${item.id}?addParents=${parent.id}&removeParents=${item.parents[0]}`,
            { method: "PATCH", headers: { "Content-Type": "application/json" } },
        );
        expect(res.status).toBe(200);
    };
    return { make, sync, syncAll, cloud, cloudFiles, files, folders, renameOnDrive, moveOnDrive };
}
