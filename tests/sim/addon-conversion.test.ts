/**
 * A vault converted for the add-on on one device while another device keeps
 * running, on the real Google Drive adapter.
 *
 * The conversion re-uploads every file into a new folder, renames the old
 * folder away and gives the new one the vault's name. Drive addresses folders by
 * id: a device that resolved the vault folder before the swap keeps that id and
 * goes on working in the OLD folder unless it looks the folder up again. The
 * conversion tests so far played the other device as plain cloud writes, so
 * nothing ran a second SyncManager through the swap.
 *
 * Every device runs the real SyncManager, MigrationService, GoogleDriveAdapter
 * and path resolver against FakeDriveServer. The engine stands in for the
 * add-on: it can be locked, and decrypting bytes it did not produce fails.
 *
 * @pass_criteria
 * - the running device notices the conversion at its next sync, without restart,
 *   and stops syncing until it is unlocked
 * - nothing it does before the unlock reaches the converted vault as plain bytes
 * - after the unlock both devices sync without a decryption error, every file of
 *   the converted vault decrypts, and edits made on either device reach the other
 * - an edit made on the running device before it noticed the conversion is kept
 * - an edit made in the converted vault meanwhile reaches the running device
 *   without a conflict copy when the note was untouched there; a note edited on
 *   both sides keeps both edits; edits that do not overlap are merged from the
 *   converted version as the base, without a conflict copy
 * - no file is renamed to "name (2)", in the cloud or on a device
 * - a note deleted in the converted vault meanwhile comes back (never lost)
 * - the same holds when the running device is restarted instead
 * - a note pushed into the old folder too late to be converted reaches the
 *   converted vault once (by its device or by the cleanup of the old folder),
 *   and stays deleted when it was deleted there, whichever way it arrived
 * - a note renamed before its device followed is renamed in the vault, not copied
 * - of two devices that start a conversion, one gives up before the folders are
 *   swapped and follows the other's conversion
 * - a converting device closed at any step leaves a vault every device can sync
 *   with: the run is given up, or its folder swap completed, at the next start;
 *   no device creates an empty vault folder while the vault's name is free
 * - files the converting device leaves out by its settings are converted too
 * - a vault folder renamed or deleted by hand is rebuilt, with the vault-lock
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { SimDevice } from "./sim-device";
import { Rng } from "./rng";
import { drive } from "./simulation";
import { FakeDriveServer, driveAdapterOnFakeServer } from "../helpers/fake-drive-server";
import { createMockEngine, MOCK_TAG_SIZE } from "../helpers/mock-crypto-engine";
import { DecryptionError } from "../../src/encryption/errors";
import type { CloudAdapter } from "../../src/types/adapter";
import type { ICryptoEngine } from "../../src/encryption/interfaces";
import { PlanDecision } from "../../src/sync-manager/sync-plan";
import { listTrash, restoreFromTrash, trashAdapterOf } from "../../src/sync-manager/remote-trash";
import { isConflictCopyPath } from "../../src/sync-manager/conflict-resolution";

const PASSWORD = "pw";

/** Lockable engine; its ciphertext carries a marker, anything else fails to decrypt */
function lockableEngine(): ICryptoEngine & { unlocked: boolean } {
    const engine = createMockEngine({
        async initializeNewVault() {
            engine.unlocked = true;
            return "LOCK";
        },
        async unlockVault(_blob: string, password: string) {
            if (password !== PASSWORD) throw new Error("Invalid password");
            engine.unlocked = true;
        },
        isUnlocked: () => engine.unlocked,
        async encrypt(data: ArrayBuffer) {
            if (!engine.unlocked) throw new Error("Locked");
            const plain = new Uint8Array(data);
            const ct = new Uint8Array(plain.byteLength + MOCK_TAG_SIZE);
            ct.set(plain, 0);
            ct.fill(0xdd, plain.byteLength);
            return { ciphertext: ct.buffer, iv: new Uint8Array(12).fill(0xbb) };
        },
        async decrypt(ciphertext: ArrayBuffer, iv: Uint8Array) {
            if (!engine.unlocked) throw new Error("Locked");
            const ct = new Uint8Array(ciphertext);
            const n = ct.byteLength - MOCK_TAG_SIZE;
            const ok = n >= 0 && iv.every((b) => b === 0xbb) && ct.subarray(n).every((b) => b === 0xdd);
            if (!ok) throw new DecryptionError("Decryption failed", "authentication");
            return ct.slice(0, n).buffer;
        },
    }) as ICryptoEngine & { unlocked: boolean };
    engine.unlocked = false;
    return engine;
}

interface DriveItem { id: string; name: string; parents: string[]; mimeType: string; content?: Uint8Array; trashed?: boolean }

async function setup() {
    vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
        now: Date.UTC(2026, 0, 1),
    });
    const rng = new Rng(47);
    vi.spyOn(Math, "random").mockImplementation(() => rng.next());
    const server = new FakeDriveServer();
    const logs: string[] = [];
    /** Notice keys per device, in order */
    const notices: Record<string, string[]> = {};
    /** How often the plugin was told to ask the user (install the add-on / password) */
    const prompts: Record<string, number> = {};
    const make = async (name: string, addonInstalled = true) => {
        const engine = lockableEngine();
        const state = { installed: addonInstalled };
        const dev: SimDevice = new SimDevice({
            name,
            fs: "linux",
            rng: rng.fork(name.charCodeAt(0)),
            maxEventDelayMs: 0,
            clockSkewMs: 0,
            log: (d: string, m: string) => {
                logs.push(`[${d}] ${m}`);
                if (process.env.SIMLOG) console.log(`[${d}] ${m}`);
            },
            // A restarted app resolves the vault folder anew
            cloudView: () => driveAdapterOnFakeServer(server).adapter as unknown as CloudAdapter,
        });
        notices[name] = [];
        prompts[name] = 0;
        const wire = (d: SimDevice) => {
            // The add-on (when installed) is loaded, but the vault is not converted yet
            d.sm.cryptoEngine = state.installed ? engine : null;
            const notify = d.sm.notify.bind(d.sm);
            d.sm.notify = async (key: string, ...rest: []) => {
                notices[name].push(key);
                return notify(key, ...rest);
            };
            d.sm.onVaultAccessRequired = async () => void prompts[name]++;
        };
        dev.onBoot = wire;
        wire(dev);
        await dev.init();
        /** The user installs the add-on from the dialog the plugin opened */
        const install = () => {
            state.installed = true;
            dev.sm.cryptoEngine = engine;
        };
        return { dev, engine, install };
    };
    const sync = async (dev: SimDevice, scan = false, trigger: "manual-sync" | "timer-sync" = "manual-sync") => {
        await vi.advanceTimersByTimeAsync(50);
        expect(await drive(dev.startSync(trigger, scan), 600_000)).toBe("ok");
        expect(await drive(dev.transfersSettled(), 600_000)).toBe("ok");
    };
    const items = () =>
        [...(server as unknown as { items: Map<string, DriveItem> }).items.values()].filter((i) => !i.trashed);
    const pathOf = (it: DriveItem): string => {
        const parent = items().find((x) => x.id === it.parents[0]);
        return parent ? `${pathOf(parent)}/${it.name}` : it.name;
    };
    /** User files of the folder that carries the vault's name now: path -> stored bytes */
    const vaultFiles = (): Record<string, Uint8Array> => {
        const out: Record<string, Uint8Array> = {};
        for (const it of items()) {
            if (it.mimeType.endsWith("folder")) continue;
            const p = pathOf(it);
            if (!p.startsWith("ContractRoot/ContractVault/")) continue;
            const rel = p.slice("ContractRoot/ContractVault/".length);
            // The lock files are plain by design; everything else is stored encrypted
            if (rel.endsWith("/vault-lock.vault") || rel === "migration.lock") continue;
            out[rel] = it.content ?? new Uint8Array();
        }
        return out;
    };
    const folderNames = () =>
        items().filter((i) => i.mimeType.endsWith("folder") && pathOf(i).split("/").length === 2).map((i) => i.name);
    /**
     * Convert the vault on `dev` the way the add-on's setup dialog does.
     * keepOld: the old folder looks changed since the catch-up read it (as after
     * a late push), so it stays until the next sync of `dev` cleans it up.
     */
    const convert = async (dev: SimDevice, opts: { keepOld?: boolean } = {}) => {
        const svc = dev.sm.migrationService;
        if (opts.keepOld) {
            const unchanged = svc as unknown as { oldFolderUnchanged: (name: string) => Promise<boolean> };
            const real = unchanged.oldFolderUnchanged.bind(svc);
            unchanged.oldFolderUnchanged = async () => false;
            try {
                await convertWith(dev);
            } finally {
                unchanged.oldFolderUnchanged = real;
            }
            return;
        }
        await convertWith(dev);
    };
    const convertWith = async (dev: SimDevice) => {
        const svc = dev.sm.migrationService;
        const temp = await svc.startMigration(PASSWORD);
        await svc.runMigration(temp, () => {});
        await svc.finalizeMigration(temp);
        dev.settings.e2eeEnabled = true;
    };
    /**
     * The converting device does not clean the old folder up until the returned
     * function is called (as when its app is closed right after the conversion)
     */
    const holdCleanup = (dev: SimDevice) => {
        const svc = dev.sm.migrationService;
        const real = svc.finishBackupCleanup.bind(svc);
        svc.finishBackupCleanup = async () => {};
        return () => {
            svc.finishBackupCleanup = real;
        };
    };
    /** Delete a cloud item the way another client does (shows up in the change feed) */
    const remove = async (id: string) => {
        await driveAdapterOnFakeServer(server).adapter.deleteFile(id);
    };
    return { server, make, sync, vaultFiles, folderNames, convert, holdCleanup, logs, notices, prompts, items, pathOf, remove };
}

/** Stored bytes of a converted file: the plain text followed by the engine's marker */
const decryptable = (b: Uint8Array) =>
    b.byteLength >= 12 + MOCK_TAG_SIZE && b.subarray(0, 12).every((x) => x === 0xbb) && b.subarray(-MOCK_TAG_SIZE).every((x) => x === 0xdd);

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("vault converted while another device runs (Drive)", () => {
    /**
     * What the running device finds of the old folder at its next sync:
     * - lock: the migration lock is still in it (the usual case)
     * - no-lock: the lock is gone (only the change feed shows the swap)
     * - deleted: the old folder was deleted already
     */
    const cases: Array<{ restartA: boolean; old: "lock" | "no-lock" | "deleted"; addon: boolean }> = [
        { restartA: false, old: "lock", addon: true },
        { restartA: false, old: "no-lock", addon: true },
        { restartA: false, old: "deleted", addon: true },
        { restartA: true, old: "lock", addon: true },
        { restartA: true, old: "deleted", addon: true },
        { restartA: false, old: "lock", addon: false },
        { restartA: false, old: "no-lock", addon: false },
        { restartA: false, old: "deleted", addon: false },
        { restartA: true, old: "lock", addon: false },
    ];
    for (const { restartA, old, addon } of cases) {
        const title = `the other device ${restartA ? "restarts" : "keeps running"} (add-on ${addon ? "installed" : "missing"}), old folder: ${old}`;
        it(title, async () => {
            const t = await setup();
            const a = await t.make("A", addon);
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("dir/two.md", "two\n");
            await a.dev.userCreate("both.md", "both\n");
            await a.dev.userCreate("gone.md", "gone\n");
            await t.sync(a.dev);
            await t.sync(b.dev);
            await t.sync(a.dev);
            expect(b.dev.userFiles()).toEqual({ "one.md": "one\n", "dir/two.md": "two\n", "both.md": "both\n", "gone.md": "gone\n" });

            // The old folder stays only when it changed after the catch-up and B has
            // not cleaned it up yet; otherwise the conversion deletes it at once
            if (old !== "deleted") t.holdCleanup(b.dev);
            await t.convert(b.dev, { keepOld: old !== "deleted" });
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            if (old === "deleted") {
                expect(t.folderNames().filter((n) => n.includes("-Backup-")), "the unencrypted old folder is deleted at once").toEqual([]);
            }

            // B goes on working in the converted vault before A follows
            await b.dev.userEdit("dir/two.md", "two\nedited on B\n");
            await b.dev.userEdit("both.md", "both\nB's line\n");
            await b.dev.userDelete("gone.md");
            await t.sync(b.dev);

            if (old === "no-lock") {
                const backup = t.items().find((i) => i.name.includes("-Backup-"))!;
                const lock = t.items().find((i) => i.name === "migration.lock" && i.parents[0] === backup.id)!;
                await t.remove(lock.id);
            }

            // A edits a note before it knows of the conversion, then syncs
            await a.dev.userEdit("one.md", "one\nedited on A\n");
            await a.dev.userEdit("both.md", "both\nA's line\n");
            await a.dev.userCreate("late.md", "late\n");
            if (restartA) await a.dev.restart();
            t.notices.A.length = 0;
            await t.sync(a.dev);
            expect(a.dev.settings.e2eeEnabled, "A noticed the conversion").toBe(true);
            expect(a.dev.syncErrors, "following the conversion is not a sync error").toEqual([]);
            // The very sync that finds the conversion stops, says why and asks the user
            // (a sync that learns of it from the change feed has announced its start already)
            expect(t.notices.A.filter((k) => k !== "noticeSyncing")).toEqual([addon ? "noticeE2EEAutoEnabled" : "noticeAddonRequired"]);
            expect(t.prompts.A, "asked to install the add-on / enter the password, once").toBe(1);
            // Locked: nothing of A may reach the converted vault
            await t.sync(a.dev);
            expect(t.prompts.A).toBe(1);
            expect(t.notices.A.at(-1)).toBe(addon ? "noticeVaultLocked" : "noticeAddonRequired");
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), `before unlock: ${p}`).toBe(true);

            if (!addon) a.install();
            await a.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 3; i++) {
                await t.sync(a.dev);
                await t.sync(b.dev);
            }
            await b.dev.userCreate("three.md", "three\n");
            await a.dev.userCreate("four.md", "four\n");
            for (let i = 0; i < 3; i++) {
                await t.sync(b.dev);
                await t.sync(a.dev);
            }
            await t.sync(a.dev, true);
            await t.sync(b.dev, true);

            const failures = t.logs.filter((l) => /decrypt|DecryptionError/i.test(l));
            expect(failures, "no decryption failure on any device").toEqual([]);
            expect(a.dev.syncErrors).toEqual([]);
            expect(b.dev.syncErrors).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), `after: ${p}`).toBe(true);
            // Conflict copies stay on the device that made them
            const synced = (f: Record<string, string>) =>
                Object.fromEntries(Object.entries(f).filter(([p]) => !p.includes("(Conflict ")));
            const fa = a.dev.userFiles();
            const fb = b.dev.userFiles();
            expect(synced(fa)).toEqual(synced(fb));
            expect(fa["one.md"]).toBe("one\nedited on A\n");
            expect(fa["dir/two.md"], "A was untouched: B's edit arrives without a conflict copy").toBe("two\nedited on B\n");
            expect(fa["three.md"]).toBe("three\n");
            expect(fa["four.md"]).toBe("four\n");
            // Edited on both sides: both lines survive (merged, or one side as a conflict copy)
            const bothTexts = Object.entries({ ...fa, ...fb }).filter(([p]) => p.startsWith("both")).map(([, c]) => c).join("|");
            expect(bothTexts).toContain("A's line");
            expect(bothTexts).toContain("B's line");
            expect(Object.keys(fa).filter((p) => / \(\d+\)\./.test(p)), 'no "(2)" duplicates').toEqual([]);
            expect(Object.keys({ ...fa, ...fb }).filter((p) => !p.startsWith("both")).sort()).toEqual(
                ["dir/two.md", "four.md", "late.md", "one.md", "three.md"],
            );
// Deleted in the converted vault before A followed: the converted vault
            // held it in the version A knows, so it is a deletion, not a new note of A
            expect(fa["gone.md"], "a note deleted in the converted vault does not come back").toBeUndefined();
            expect(Object.keys(t.vaultFiles())).not.toContain("gone.md");
            // Created on A before it knew of the conversion: never part of the
            // converted vault, so it is uploaded, not taken for a deleted note
            expect(fb["late.md"]).toBe("late\n");
        });
    }

    // Real-device report (0.19.4): the device that followed the conversion had
    // changed the plugin's settings file (it turns the add-on on there), the
    // converting device had changed it after the swap too. The base of the
    // merge is the version both last shared, the converted one: looked up by
    // the old folder's hash, it was never found in the new file's history, and
    // every such file became a conflict copy instead of being merged.
    for (const addon of [true, false]) {
        it(`a file edited on both sides after the conversion is merged, not copied (add-on ${addon ? "installed" : "missing"})`, async () => {
            const t = await setup();
            const a = await t.make("A", addon);
            const b = await t.make("B");
            const settings = (enabled: boolean, interval: number) =>
                JSON.stringify({ e2eeEnabled: enabled, interval, theme: "dark" }, null, 2);
            await a.dev.userCreate("open-data.json", settings(false, 10));
            await a.dev.userCreate("note.md", "first\n\nmiddle\n\nlast\n");
            await t.sync(a.dev);
            await t.sync(b.dev);
            await t.sync(a.dev);

            await t.convert(b.dev);
            await b.dev.userEdit("open-data.json", settings(true, 10));
            await b.dev.userEdit("note.md", "first\nB's line\n\nmiddle\n\nlast\n");
            await t.sync(b.dev);

            // A notices the conversion and stops
            await t.sync(a.dev);
            expect(a.dev.settings.e2eeEnabled).toBe(true);
            // Meanwhile A changes both files (A's settings file turns the add-on on, too)
            await a.dev.userEdit("open-data.json", JSON.stringify({ e2eeEnabled: true, interval: 30, theme: "dark" }, null, 2));
            await a.dev.userEdit("note.md", "first\n\nmiddle\n\nlast\nA's line\n");
            if (!addon) a.install();
            await a.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 3; i++) {
                await t.sync(a.dev);
                await t.sync(b.dev);
            }

            const fa = a.dev.userFiles();
            const fb = b.dev.userFiles();
            expect(Object.keys({ ...fa, ...fb }).filter((p) => p.includes("(Conflict ")), "no conflict copy").toEqual([]);
            expect(fa).toEqual(fb);
            expect(JSON.parse(fa["open-data.json"])).toEqual({ e2eeEnabled: true, interval: 30, theme: "dark" });
            expect(fa["note.md"]).toBe("first\nB's line\n\nmiddle\n\nlast\nA's line\n");
            expect(t.logs.filter((l) => /No base revision found/.test(l))).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
        });
    }

    // The quiet triggers skip the lock check while the change feed is empty: the
    // swap must show in the feed, or a device nobody touches would never follow.
    for (const old of ["lock", "deleted"] as const) {
        it(`a timer sync with nothing to do notices the conversion (old folder: ${old})`, async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            await t.sync(a.dev);
            await t.sync(b.dev);
            await t.sync(a.dev);
            // A's lock check found no lock: from now on its quiet cycles skip it
            await t.sync(a.dev, false, "timer-sync");
            expect(a.dev.settings.e2eeEnabled).toBe(false);

            if (old === "lock") t.holdCleanup(b.dev);
            await t.convert(b.dev, { keepOld: old === "lock" });
            t.notices.A.length = 0;
            await t.sync(a.dev, false, "timer-sync");

            expect(a.dev.settings.e2eeEnabled, "A noticed the conversion").toBe(true);
            expect(t.notices.A.filter((k) => k !== "noticeSyncing")).toEqual(["noticeE2EEAutoEnabled"]);
            expect(t.prompts.A).toBe(1);
            expect(a.dev.syncErrors).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
        });
    }

    for (const old of ["lock", "deleted"] as const) {
        it(`a note deleted in the converted vault but edited here meanwhile is kept (old folder: ${old})`, async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("gone.md", "gone\n");
            await a.dev.userCreate("stay.md", "stay\n");
            await t.sync(a.dev);
            await t.sync(b.dev);
            await t.sync(a.dev);
            if (old === "lock") t.holdCleanup(b.dev);
            await t.convert(b.dev, { keepOld: old === "lock" });
            await b.dev.userDelete("gone.md");
            await t.sync(b.dev);

            await a.dev.userEdit("gone.md", "gone\nedited on A after B deleted it\n");
            await t.sync(a.dev);
            await a.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 3; i++) {
                await t.sync(a.dev);
                await t.sync(b.dev);
            }

            // The edit wins over the deletion, as between any two devices
            expect(a.dev.userFiles()["gone.md"]).toBe("gone\nedited on A after B deleted it\n");
            expect(b.dev.userFiles()).toEqual(a.dev.userFiles());
            expect(a.dev.syncErrors).toEqual([]);
            expect(b.dev.syncErrors).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
        });
    }

    it("the password is changed on another device while this one runs unlocked", async () => {
        const t = await setup();
        const a = await t.make("A");
        const b = await t.make("B");
        await a.dev.userCreate("one.md", "one\n");
        await t.sync(a.dev);
        await t.sync(b.dev);
        await t.convert(b.dev);
        await t.sync(a.dev);
        await a.engine.unlockVault("LOCK", PASSWORD);
        await t.sync(a.dev);
        await t.sync(b.dev);
        t.notices.A.length = 0;
        const prompts = t.prompts.A;

        // The lock file is replaced (new password, same key), then B goes on working
        await b.dev.sm.vaultLockService.uploadLockFile("LOCK-2");
        await b.dev.userEdit("one.md", "one\nafter the change\n");
        await t.sync(b.dev);
        await a.dev.userCreate("two.md", "two\n");
        for (let i = 0; i < 2; i++) {
            await t.sync(a.dev);
            await t.sync(b.dev);
        }

        // The key in memory still fits: A keeps syncing, and is not asked again
        expect(t.prompts.A).toBe(prompts);
        expect(t.notices.A.filter((k) => /Locked|AddonRequired|AutoEnabled|Failed/.test(k))).toEqual([]);
        expect(a.dev.syncErrors).toEqual([]);
        expect(a.dev.userFiles()).toEqual({ "one.md": "one\nafter the change\n", "two.md": "two\n" });
        expect(b.dev.userFiles()).toEqual(a.dev.userFiles());
        expect(await b.dev.sm.vaultLockService.downloadLockFile()).toBe("LOCK-2");
        for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
    });

    /**
     * Four devices, each in another state when the vault is converted:
     * B converts, A runs with the add-on, D runs without the add-on, C is closed
     * (it holds edits made offline) and comes back later.
     */
    for (const old of ["kept", "deleted"] as const) {
        it(`four devices in different states follow one conversion (old folder ${old} when the closed device returns)`, async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            const c = await t.make("C");
            const d = await t.make("D", false);
            const all = [a, b, c, d];
            const round = async (devs = all, times = 3) => {
                for (let i = 0; i < times; i++) for (const x of devs) await t.sync(x.dev);
            };
            const encrypted = (when: string) => {
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), `${when}: ${p}`).toBe(true);
            };

            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("dir/two.md", "two\n");
            await a.dev.userCreate("both.md", "both\n");
            await a.dev.userCreate("gone.md", "gone\n");
            await a.dev.userCreate("ren.md", "ren\n");
            await round();
            for (const x of all) expect(Object.keys(x.dev.userFiles()).sort(), x.dev.name).toEqual(["both.md", "dir/two.md", "gone.md", "one.md", "ren.md"]);

            // C is closed from here on; it edits offline
            await c.dev.userEdit("dir/two.md", "two\nedited on C offline\n");
            await c.dev.userCreate("c-offline.md", "made on C offline\n");

            if (old === "kept") t.holdCleanup(b.dev);
            await t.convert(b.dev, { keepOld: old === "kept" });
            await b.dev.userEdit("both.md", "both\nB's line\n");
            await b.dev.userDelete("gone.md");
            await b.dev.userRename("ren.md", "renamed.md");
            await t.sync(b.dev);
            encrypted("after the conversion");

            // The two running devices: both stop at their next sync and ask the user
            await a.dev.userEdit("one.md", "one\nedited on A\n");
            await d.dev.userCreate("d.md", "made on D\n");
            t.notices.A.length = 0;
            t.notices.D.length = 0;
            await t.sync(a.dev);
            await t.sync(d.dev);
            expect(t.notices.A.filter((k) => k !== "noticeSyncing")).toEqual(["noticeE2EEAutoEnabled"]);
            expect(t.notices.D.filter((k) => k !== "noticeSyncing")).toEqual(["noticeAddonRequired"]);
            expect([t.prompts.A, t.prompts.D]).toEqual([1, 1]);
            await round([a, d], 2);
            encrypted("while A and D are locked");
            expect(Object.keys(t.vaultFiles())).not.toContain("d.md");

            // A is unlocked first; D still waits for its add-on
            await a.engine.unlockVault("LOCK", PASSWORD);
            await round([a, b, d], 2);
            encrypted("A unlocked, D without add-on");
            expect(b.dev.userFiles()["one.md"]).toBe("one\nedited on A\n");
            expect(d.dev.userFiles()["both.md"], "D takes nothing from the converted vault yet").toBe("both\n");

            // The password is changed while D and C have not followed yet
            await a.dev.sm.vaultLockService.uploadLockFile("LOCK-2");

            // C comes back (the app starts), maybe after the old folder is gone
            expect(t.folderNames().filter((n) => n.includes("-Backup-"))).toHaveLength(old === "kept" ? 1 : 0);
            await c.dev.restart();
            t.notices.C.length = 0;
            await t.sync(c.dev);
            expect(t.notices.C.filter((k) => k !== "noticeSyncing")).toEqual(["noticeE2EEAutoEnabled"]);
            encrypted("C back, locked");
            await c.engine.unlockVault("LOCK-2", PASSWORD);
            d.install();
            await d.engine.unlockVault("LOCK-2", PASSWORD);
            await round();

            // One device is locked again (app restarted without a saved password)
            a.engine.unlocked = false;
            await a.dev.restart();
            await a.dev.userCreate("while-locked.md", "made on A while locked\n");
            t.notices.A.length = 0;
            await t.sync(a.dev);
            expect(t.notices.A).toContain("noticeVaultLocked");
            expect(Object.keys(t.vaultFiles())).not.toContain("while-locked.md");
            await a.engine.unlockVault("LOCK-2", PASSWORD);

            await b.dev.userRename("renamed.md", "dir/renamed-again.md");
            await d.dev.userDelete("c-offline.md");
            await round();
            for (const x of all) await t.sync(x.dev, true);
            await round(all, 2);

            const failures = t.logs.filter((l) => /decrypt|DecryptionError/i.test(l));
            expect(failures, "no decryption failure on any device").toEqual([]);
            for (const x of all) expect(x.dev.syncErrors, x.dev.name).toEqual([]);
            encrypted("at the end");
            const synced = (f: Record<string, string>) =>
                Object.fromEntries(Object.entries(f).filter(([p]) => !p.includes("(Conflict ")));
            const fa = synced(a.dev.userFiles());
            for (const x of [b, c, d]) expect(synced(x.dev.userFiles()), x.dev.name).toEqual(fa);
            expect(fa).toEqual({
                "one.md": "one\nedited on A\n",
                "dir/two.md": "two\nedited on C offline\n",
                "both.md": "both\nB's line\n",
                "dir/renamed-again.md": "ren\n",
                "d.md": "made on D\n",
                "while-locked.md": "made on A while locked\n",
            });
            expect(Object.keys(t.vaultFiles()).filter((p) => / \(\d+\)\./.test(p)), 'no "(2)" files on the cloud').toEqual([]);
        });
    }

    /**
     * A sync another device started before the migration lock existed pushes a
     * new note into the old folder after the converting device has read it. Its
     * own device carries the note over when it follows; the converting device
     * finds it in the old folder once more when it cleans that folder up.
     */
    describe("a note pushed into the old folder too late to be converted", () => {
        const HOUR = 60 * 60 * 1000;
        /**
         * A's sync checked the locks before B created the migration lock and is
         * still sending when B is about to swap the folders: what A changed
         * (by default a new note and an edit) reaches the old folder only.
         */
        async function latePush(change?: (a: SimDevice, round: (times?: number) => Promise<void>) => Promise<unknown>) {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            const c = await t.make("C");
            const all = [a, b, c];
            const round = async (times = 3) => {
                for (let i = 0; i < times; i++) for (const x of all) await t.sync(x.dev);
            };
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("two.md", "two\n");
            await round(2);
            if (change) await change(a.dev, round);
            else {
                await a.dev.userCreate("late.md", "late\n");
                await a.dev.userEdit("one.md", "one\nlate edit on A\n");
            }
            const lock = b.dev.sm.vaultLockService;
            const rename = lock.renameFolder.bind(lock);
            let pushed = false;
            lock.renameFolder = async (id: string, name: string) => {
                if (!pushed) {
                    pushed = true;
                    const aLock = a.dev.sm.vaultLockService;
                    const check = aLock.getMigrationLock.bind(aLock);
                    aLock.getMigrationLock = async () => null;
                    await t.sync(a.dev);
                    aLock.getMigrationLock = check;
                }
                return rename(id, name);
            };
            await t.convert(b.dev);
            expect(Object.keys(t.vaultFiles())).not.toContain("late.md");
            const follow = async (x: (typeof all)[number]) => {
                await t.sync(x.dev);
                await x.engine.unlockVault("LOCK", PASSWORD);
                await t.sync(x.dev);
            };
            /** B's next sync cleans the old folder up (it was kept: A's late push arrived in it) */
            const cleanUp = async () => {
                vi.setSystemTime(Date.now() + 2 * HOUR);
                await t.sync(b.dev);
                expect(t.folderNames().filter((n) => n.includes("-Backup-")), "the old folder is gone").toEqual([]);
                await round();
            };
            const everywhere = () => ({ ...a.dev.userFiles(), ...b.dev.userFiles(), ...c.dev.userFiles() });
            const noErrors = () => {
                for (const x of all) expect(x.dev.syncErrors, x.dev.name).toEqual([]);
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            };
            return { t, a, b, c, round, follow, cleanUp, everywhere, noErrors };
        }

        it("is taken from the old folder when its device never comes back", async () => {
            const s = await latePush();
            await s.follow(s.c);
            await s.cleanUp();
            expect(s.b.dev.userFiles()["late.md"]).toBe("late\n");
            expect(s.c.dev.userFiles()["late.md"]).toBe("late\n");
            expect(decryptable(s.t.vaultFiles()["late.md"])).toBe(true);
        });

        it("stays deleted when it was carried over and deleted in the vault before the cleanup", async () => {
            const s = await latePush();
            await s.follow(s.a);
            await s.follow(s.c);
            await s.round();
            expect(s.c.dev.userFiles()["late.md"], "A carried its note over").toBe("late\n");
            await s.c.dev.userDelete("late.md");
            await s.round();
            expect(Object.keys(s.everywhere())).not.toContain("late.md");
            await s.cleanUp();
            expect(Object.keys(s.everywhere()).sort(), "the deleted note does not come back").toEqual(["one.md", "two.md"]);
            expect(Object.keys(s.t.vaultFiles()).filter((p) => !p.startsWith(".obsidian/")).sort()).toEqual(["one.md", "two.md"]);
            expect(s.b.dev.userFiles()["one.md"]).toBe("one\nlate edit on A\n");
            s.noErrors();
        });

        it("stays deleted when its device was closed between following and sending it again", async () => {
            const s = await latePush(async (a) => a.userCreate("late.md", "late\n"));
            await s.t.sync(s.a.dev);
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            // A follows the conversion, and the app is closed before anything is sent
            const push = s.a.dev.sm.smartPush.bind(s.a.dev.sm);
            s.a.dev.sm.smartPush = async () => {
                throw new Error("app closed");
            };
            await s.a.dev.startSync("manual-sync", false).catch(() => {});
            await vi.advanceTimersByTimeAsync(1000);
            s.a.dev.sm.smartPush = push;
            s.a.dev.syncErrors.length = 0;
            expect(Object.keys(s.t.vaultFiles())).not.toContain("late.md");
            // Meanwhile the cleanup carries the note over, and it is deleted on C
            await s.follow(s.c);
            vi.setSystemTime(Date.now() + 2 * HOUR);
            for (let i = 0; i < 2; i++) for (const x of [s.b, s.c]) await s.t.sync(x.dev);
            expect(s.c.dev.userFiles()["late.md"], "the cleanup carried the note over").toBe("late\n");
            await s.c.dev.userDelete("late.md");
            for (let i = 0; i < 2; i++) for (const x of [s.c, s.b]) await s.t.sync(x.dev);
            // A is opened again
            await s.a.dev.restart();
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            await s.round();
            expect(Object.keys(s.everywhere()).sort(), "the deleted note does not come back").toEqual(["one.md", "two.md"]);
            expect(Object.keys(s.t.vaultFiles()).filter((p) => !p.startsWith(".obsidian/")).sort()).toEqual(["one.md", "two.md"]);
            s.noErrors();
        });

        it("the deletion on its device is reviewed like any other: held back, the note is kept and sent again", async () => {
            const s = await latePush(async (a) => a.userCreate("late.md", "late\n"));
            await s.t.sync(s.a.dev);
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            const push = s.a.dev.sm.smartPush.bind(s.a.dev.sm);
            s.a.dev.sm.smartPush = async () => {
                throw new Error("app closed");
            };
            await s.a.dev.startSync("manual-sync", false).catch(() => {});
            await vi.advanceTimersByTimeAsync(1000);
            s.a.dev.sm.smartPush = push;
            s.a.dev.syncErrors.length = 0;
            await s.follow(s.c);
            vi.setSystemTime(Date.now() + 2 * HOUR);
            for (let i = 0; i < 2; i++) for (const x of [s.b, s.c]) await s.t.sync(x.dev);
            await s.c.dev.userDelete("late.md");
            for (let i = 0; i < 2; i++) for (const x of [s.c, s.b]) await s.t.sync(x.dev);
            await s.a.dev.restart();
            const reviewed: string[][] = [];
            s.a.dev.sm.planGuard = {
                review: async (plan) => {
                    reviewed.push(plan.changes.filter((c) => c.action === "delete-local").map((c) => c.path));
                    return PlanDecision.holdAll(plan);
                },
            };
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            await s.round();
            expect(reviewed.flat()).toContain("late.md");
            expect(s.a.dev.userFiles()["late.md"], "kept on the device that held it back").toBe("late\n");
            expect(s.c.dev.userFiles()["late.md"], "sent again").toBe("late\n");
            s.noErrors();
        });

        it("a late edit stays deleted when it was carried over and deleted while its device was closed", async () => {
            const s = await latePush(async (a) => a.userEdit("one.md", "one\nlate edit on A\n"));
            await s.t.sync(s.a.dev);
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            const push = s.a.dev.sm.smartPush.bind(s.a.dev.sm);
            s.a.dev.sm.smartPush = async () => {
                throw new Error("app closed");
            };
            await s.a.dev.startSync("manual-sync", false).catch(() => {});
            await vi.advanceTimersByTimeAsync(1000);
            s.a.dev.sm.smartPush = push;
            s.a.dev.syncErrors.length = 0;
            await s.follow(s.c);
            vi.setSystemTime(Date.now() + 2 * HOUR);
            for (let i = 0; i < 2; i++) for (const x of [s.b, s.c]) await s.t.sync(x.dev);
            expect(s.c.dev.userFiles()["one.md"], "the cleanup carried the edit over").toBe("one\nlate edit on A\n");
            await s.c.dev.userDelete("one.md");
            for (let i = 0; i < 2; i++) for (const x of [s.c, s.b]) await s.t.sync(x.dev);
            await s.a.dev.restart();
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            await s.round();
            expect(Object.keys(s.everywhere()).sort(), "the deleted note does not come back").toEqual(["two.md"]);
            s.noErrors();
        });

        it("an edit made here is still kept when another version of the note was deleted", async () => {
            const s = await latePush();
            for (const x of [s.a, s.c]) await s.follow(x);
            await s.round();
            await s.a.dev.userEdit("two.md", "two\nedited on A\n");
            await s.c.dev.userDelete("two.md");
            await s.t.sync(s.c.dev);
            await s.round();
            expect(s.everywhere()["two.md"], "deleted in the older version only").toBe("two\nedited on A\n");
            s.noErrors();
        });

        it("is sent again after such a stop when nobody deleted it", async () => {
            const s = await latePush(async (a) => a.userCreate("late.md", "late\n"));
            await s.t.sync(s.a.dev);
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            const push = s.a.dev.sm.smartPush.bind(s.a.dev.sm);
            s.a.dev.sm.smartPush = async () => {
                throw new Error("app closed");
            };
            await s.a.dev.startSync("manual-sync", false).catch(() => {});
            await vi.advanceTimersByTimeAsync(1000);
            s.a.dev.sm.smartPush = push;
            s.a.dev.syncErrors.length = 0;
            await s.a.dev.restart();
            await s.a.engine.unlockVault("LOCK", PASSWORD);
            await s.follow(s.c);
            await s.round();
            expect(s.c.dev.userFiles()["late.md"]).toBe("late\n");
            expect(s.b.dev.userFiles()["late.md"]).toBe("late\n");
            s.noErrors();
        });

        it("a note deleted and made again with the same content before it was pushed late is kept", async () => {
            const s = await latePush(async (a, round) => {
                await a.userDelete("two.md");
                await round();
                await a.userCreate("two.md", "two\n");
            });
            await s.follow(s.c);
            await s.follow(s.a);
            await s.round();
            await s.cleanUp();
            for (const x of [s.a, s.b, s.c]) expect(x.dev.userFiles()["two.md"], x.dev.name).toBe("two\n");
            s.noErrors();
        });

        it("a note deleted and made again with the same content is kept when its device follows after the cleanup", async () => {
            const s = await latePush(async (a, round) => {
                await a.userDelete("two.md");
                await round();
                await a.userCreate("two.md", "two\n");
            });
            await s.follow(s.c);
            await s.cleanUp();
            await s.follow(s.a);
            await s.round();
            for (const x of [s.a, s.b, s.c]) expect(x.dev.userFiles()["two.md"], x.dev.name).toBe("two\n");
            s.noErrors();
        });

        it("a late edit taken by the cleanup is not lost when the converting device fails to send it", async () => {
            const s = await latePush();
            await s.follow(s.c);
            // B takes A's late versions, and its sync fails before they are sent
            vi.setSystemTime(Date.now() + 2 * HOUR);
            const push = s.b.dev.sm.smartPush.bind(s.b.dev.sm);
            s.b.dev.sm.smartPush = async () => {
                throw new Error("network down");
            };
            await s.b.dev.startSync("manual-sync", false).catch(() => {});
            await vi.advanceTimersByTimeAsync(1000);
            s.b.dev.syncErrors.length = 0;
            // A follows meanwhile
            await s.follow(s.a);
            expect(s.a.dev.userFiles()["one.md"], "A keeps its late edit").toBe("one\nlate edit on A\n");
            s.b.dev.sm.smartPush = push;
            await s.round();
            await s.t.sync(s.b.dev);
            await s.round();
            for (const x of [s.a, s.b, s.c]) {
                expect(x.dev.userFiles()["one.md"], x.dev.name).toBe("one\nlate edit on A\n");
                expect(x.dev.userFiles()["late.md"], x.dev.name).toBe("late\n");
            }
            expect(s.t.folderNames().filter((n) => n.includes("-Backup-")), "the old folder is gone in the end").toEqual([]);
            s.noErrors();
        });

        it("stays deleted when the converting device never held it", async () => {
            const s = await latePush();
            await s.follow(s.a);
            await s.follow(s.c);
            // B does not sync between the upload and the deletion
            await s.c.dev.userDelete("late.md");
            await s.t.sync(s.c.dev);
            await s.cleanUp();
            expect(Object.keys(s.everywhere()).sort()).toEqual(["one.md", "two.md"]);
            s.noErrors();
        });

        it("stays deleted when its device follows only after the cleanup and the deletion", async () => {
            const s = await latePush();
            await s.follow(s.c);
            // The cleanup brings A's late note into the vault; then it is deleted there
            vi.setSystemTime(Date.now() + 2 * HOUR);
            for (let i = 0; i < 2; i++) for (const x of [s.b, s.c]) await s.t.sync(x.dev);
            expect(s.c.dev.userFiles()["late.md"]).toBe("late\n");
            await s.c.dev.userDelete("late.md");
            for (let i = 0; i < 2; i++) for (const x of [s.c, s.b]) await s.t.sync(x.dev);
            await s.follow(s.a);
            await s.round();
            expect(Object.keys(s.everywhere()).sort()).toEqual(["one.md", "two.md"]);
            s.noErrors();
        });

        it("stays deleted when its device deleted it before following the conversion", async () => {
            const s = await latePush();
            await s.a.dev.userDelete("late.md");
            await s.follow(s.a);
            await s.follow(s.c);
            await s.round();
            await s.cleanUp();
            expect(Object.keys(s.everywhere()).sort()).toEqual(["one.md", "two.md"]);
            s.noErrors();
        });

        it("a late edit of a converted note stays on its device and reaches the others without the cleanup", async () => {
            const s = await latePush();
            expect(new TextDecoder().decode(s.t.vaultFiles()["one.md"])).not.toContain("late edit on A");
            await s.follow(s.a);
            expect(s.a.dev.userFiles()["one.md"], "A's own edit is not replaced by the older converted version").toBe("one\nlate edit on A\n");
            await s.follow(s.c);
            await s.round();
            for (const x of [s.a, s.b, s.c]) expect(x.dev.userFiles()["one.md"], x.dev.name).toBe("one\nlate edit on A\n");
            await s.cleanUp();
            expect(Object.keys(s.everywhere()).sort(), "no conflict copy").toEqual(["late.md", "one.md", "two.md"]);
            s.noErrors();
        });

        it("a late edit and an edit made in the converted vault before its device followed are both kept", async () => {
            const s = await latePush();
            await s.follow(s.c);
            await s.c.dev.userEdit("one.md", "one\nedited on C in the converted vault\n");
            await s.t.sync(s.c.dev);
            await s.follow(s.a);
            await s.round();
            await s.cleanUp();
            const texts = Object.entries(s.everywhere()).filter(([p]) => p.startsWith("one")).map(([, c]) => c).join("|");
            expect(texts).toContain("late edit on A");
            expect(texts).toContain("edited on C in the converted vault");
            for (const x of [s.a, s.b, s.c]) expect(x.dev.userFiles()["one.md"], x.dev.name).toBe(s.a.dev.userFiles()["one.md"]);
            s.noErrors();
        });

        it("a late edit is kept as a copy when the old folder was removed by hand before its device followed", async () => {
            const s = await latePush();
            await s.t.remove(s.t.items().find((i) => i.name.includes("-Backup-"))!.id);
            await s.follow(s.a);
            const onA = s.a.dev.userFiles();
            expect(onA["one.md"], "the vault's version, as nobody can tell which one is newer").toBe("one\n");
            const copies = Object.entries(onA).filter(([p]) => p.startsWith("one (Conflict "));
            expect(copies.map(([, c]) => c), "the content A held is not lost").toEqual(["one\nlate edit on A\n"]);
            expect(onA["late.md"]).toBe("late\n");
            s.noErrors();
        });

        const lateDelete = (dev: SimDevice) => dev.userDelete("two.md").then(() => {});
        const lateRename = (dev: SimDevice) => dev.userRename("two.md", "dir/moved.md").then(() => {});

        it("a late deletion is carried over by its device at once", async () => {
            const s = await latePush(lateDelete);
            expect(Object.keys(s.t.vaultFiles()), "converted although A had deleted it").toContain("two.md");
            await s.follow(s.a);
            expect(Object.keys(s.a.dev.userFiles())).toEqual(["one.md"]);
            await s.follow(s.c);
            await s.round();
            expect(Object.keys(s.everywhere())).toEqual(["one.md"]);
            await s.cleanUp();
            expect(Object.keys(s.everywhere())).toEqual(["one.md"]);
            s.noErrors();
        });

        it("a late deletion is carried over after a restart of its device, too", async () => {
            const s = await latePush(lateDelete);
            await s.a.dev.restart();
            await s.follow(s.a);
            await s.follow(s.c);
            await s.round();
            expect(Object.keys(s.everywhere())).toEqual(["one.md"]);
            s.noErrors();
        });

        it("a late deletion whose device never comes back is carried out by the cleanup", async () => {
            const s = await latePush(lateDelete);
            await s.follow(s.c);
            expect(s.c.dev.userFiles()["two.md"]).toBe("two\n");
            await s.cleanUp();
            expect(Object.keys({ ...s.b.dev.userFiles(), ...s.c.dev.userFiles() })).toEqual(["one.md"]);
        });

        it("a late deletion does not touch a note edited in the vault since", async () => {
            const s = await latePush(lateDelete);
            await s.follow(s.c);
            await s.c.dev.userEdit("two.md", "two\nedited on C after the conversion\n");
            await s.t.sync(s.c.dev);
            await s.follow(s.a);
            await s.round();
            await s.cleanUp();
            for (const x of [s.a, s.b, s.c]) expect(x.dev.userFiles()["two.md"], x.dev.name).toBe("two\nedited on C after the conversion\n");
            s.noErrors();
        });

        it("a late rename ends as a rename, not as a copy", async () => {
            const s = await latePush(lateRename);
            await s.follow(s.a);
            await s.follow(s.c);
            await s.round();
            await s.cleanUp();
            for (const x of [s.a, s.b, s.c]) expect(x.dev.userFiles(), x.dev.name).toEqual({ "one.md": "one\n", "dir/moved.md": "two\n" });
            s.noErrors();
        });

        it("a late rename whose device never comes back leaves the note under its old name", async () => {
            const s = await latePush(lateRename);
            await s.follow(s.c);
            await s.cleanUp();
            for (const x of [s.b, s.c]) expect(x.dev.userFiles(), x.dev.name).toEqual({ "one.md": "one\n", "two.md": "two\n" });
        });

        it("a note kept under its old name after a late rename is not deleted by the cleanup", async () => {
            const s = await latePush(lateRename);
            await s.follow(s.a);
            await s.follow(s.c);
            await s.round();
            // The user finds the note under both names and removes the new one
            const files = s.c.dev.userFiles();
            if (files["two.md"] !== undefined && files["dir/moved.md"] !== undefined) {
                await s.c.dev.userDelete("dir/moved.md");
                await s.round();
            }
            await s.cleanUp();
            expect(Object.values(s.everywhere()), "the note's content is somewhere").toContain("two\n");
            s.noErrors();
        });

        it("keeps an edit made to it in the vault before the cleanup", async () => {
            const s = await latePush();
            await s.follow(s.a);
            await s.follow(s.c);
            await s.round();
            await s.c.dev.userEdit("late.md", "late\nedited on C\n");
            await s.round();
            await s.cleanUp();
            for (const x of [s.a, s.b, s.c]) expect(x.dev.userFiles()["late.md"], x.dev.name).toBe("late\nedited on C\n");
            s.noErrors();
        });
    });

    /**
     * A device that was behind when the vault was converted: the note it pushed
     * last was edited on another device before the conversion. The conversion
     * never read this device's version either, but here the vault's is the newer.
     * With the old folder kept, the old folder tells; deleted at once, nothing
     * but a clock could (and the clocks of two devices may differ by any
     * amount): the version here is kept as a copy, one too many.
     */
    for (const old of ["kept", "deleted at once"] as const) {
        it(`a device that was behind takes the converted version (old folder ${old})`, async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            await t.sync(a.dev);
            await t.sync(b.dev);
            await b.dev.userEdit("one.md", "one\nedited on B before the conversion\n");
            await t.sync(b.dev);
            if (old === "kept") t.holdCleanup(b.dev);
            await t.convert(b.dev, { keepOld: old === "kept" });
            expect(t.folderNames().filter((n) => n.includes("-Backup-"))).toHaveLength(old === "kept" ? 1 : 0);
            await t.sync(a.dev);
            await a.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            const shared = (x: SimDevice) => Object.fromEntries(Object.entries(x.userFiles()).filter(([p]) => !isConflictCopyPath(p)));
            expect(shared(a.dev)).toEqual({ "one.md": "one\nedited on B before the conversion\n" });
            expect(b.dev.userFiles()).toEqual(shared(a.dev));
            const copies = Object.entries(a.dev.userFiles()).filter(([p]) => isConflictCopyPath(p));
            if (old === "kept") expect(copies, "no copy").toEqual([]);
            else expect(copies.map(([, c]) => c)).toEqual(["one\n"]);
            expect(a.dev.syncErrors).toEqual([]);
        });
    }

    /** Renames made on a device before it follows the conversion */
    describe("a note renamed here before this device followed the conversion", () => {
        async function renamed(edit: "none" | "here" | "there") {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("keep.md", "keep\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            await t.convert(b.dev);
            if (edit === "there") {
                await b.dev.userEdit("one.md", "one\nedited on B\n");
                await t.sync(b.dev);
            }
            await a.dev.userRename("one.md", "dir/moved.md");
            if (edit === "here") await a.dev.userEdit("dir/moved.md", "one\nedited on A\n");
            await t.sync(a.dev);
            await a.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 3; i++) for (const x of [a, b]) await t.sync(x.dev);
            for (const x of [a, b]) await t.sync(x.dev, true);
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            expect(a.dev.syncErrors).toEqual([]);
            expect(b.dev.syncErrors).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            expect(b.dev.userFiles()).toEqual(a.dev.userFiles());
            return a.dev.userFiles();
        }

        it("is renamed in the converted vault, not copied", async () => {
            expect(await renamed("none")).toEqual({ "dir/moved.md": "one\n", "keep.md": "keep\n" });
        });

        it("keeps the edit made here with the rename", async () => {
            expect(await renamed("here")).toEqual({ "dir/moved.md": "one\nedited on A\n", "keep.md": "keep\n" });
        });

        it("keeps the edit made in the converted vault meanwhile", async () => {
            expect(await renamed("there")).toEqual({ "dir/moved.md": "one\nedited on B\n", "keep.md": "keep\n" });
        });
    });

    /** Two devices start to convert the same vault */
    describe("two devices start the conversion at the same time", () => {
        async function twoConverters() {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("dir/two.md", "two\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            const start = async (x: typeof a, seesOthers: boolean) => {
                const lock = x.dev.sm.vaultLockService;
                const list = lock.listMigrationLocks.bind(lock);
                // The cloud's listing can lag: the other device's lock is not in it yet
                const get = lock.getMigrationLock.bind(lock);
                if (!seesOthers) {
                    lock.listMigrationLocks = async () => (await list()).filter((l) => l.deviceId === x.dev.sm.deviceId);
                    lock.getMigrationLock = async () => null;
                }
                try {
                    return await x.dev.sm.migrationService.startMigration(PASSWORD);
                } finally {
                    lock.listMigrationLocks = list;
                    lock.getMigrationLock = get;
                }
            };
            const finish = async (x: typeof a, temp: CloudAdapter) => {
                await x.dev.sm.migrationService.runMigration(temp, () => {});
                await x.dev.sm.migrationService.finalizeMigration(temp);
                x.dev.settings.e2eeEnabled = true;
            };
            const settle = async (winner: typeof a, loser: typeof a) => {
                expect(loser.dev.sm.syncState).toBe("IDLE");
                expect(loser.dev.sm.migrationService.isMigrating).toBe(false);
                expect(t.folderNames().filter((n) => n.includes("Temp-Encrypted")), "no temporary folder left").toEqual([]);
                expect(t.folderNames().filter((n) => n === "ContractVault")).toHaveLength(1);
                expect(t.folderNames().filter((n) => n.includes("-Backup-")), "the unencrypted old folder is deleted at once").toEqual([]);
                // The device that gave up follows the conversion like any other device
                await t.sync(loser.dev);
                expect(loser.dev.settings.e2eeEnabled).toBe(true);
                await loser.engine.unlockVault("LOCK", PASSWORD);
                await loser.dev.userCreate("after.md", "after\n");
                for (let i = 0; i < 3; i++) for (const x of [loser, winner]) await t.sync(x.dev);
                expect(winner.dev.userFiles()).toEqual({ "one.md": "one\n", "dir/two.md": "two\n", "after.md": "after\n" });
                expect(loser.dev.userFiles()).toEqual(winner.dev.userFiles());
                expect(winner.dev.syncErrors).toEqual([]);
                expect(loser.dev.syncErrors).toEqual([]);
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
                expect(Object.keys(t.vaultFiles()).filter((p) => / \(\d+\)\./.test(p))).toEqual([]);
            };
            return { t, a, b, start, finish, settle };
        }

        it("the second device is refused when it sees the first one's lock", async () => {
            const s = await twoConverters();
            const tempA = (await s.start(s.a, true)) as CloudAdapter;
            await vi.advanceTimersByTimeAsync(10);
            await expect(s.start(s.b, true)).rejects.toThrow(/Another device/);
            expect(s.b.dev.sm.syncState).toBe("IDLE");
            await s.finish(s.a, tempA);
            await s.settle(s.a, s.b);
        });

        it("the device with the later lock gives up before the swap when it finishes first", async () => {
            const s = await twoConverters();
            const tempA = (await s.start(s.a, true)) as CloudAdapter;
            await vi.advanceTimersByTimeAsync(10);
            const tempB = (await s.start(s.b, false)) as CloudAdapter;
            await expect(s.finish(s.b, tempB)).rejects.toThrow(/Migration stopped/);
            await s.finish(s.a, tempA);
            await s.settle(s.a, s.b);
        });

        it("the device with the later lock gives up when the other one has swapped already", async () => {
            const s = await twoConverters();
            const tempA = (await s.start(s.a, true)) as CloudAdapter;
            await vi.advanceTimersByTimeAsync(10);
            const tempB = (await s.start(s.b, false)) as CloudAdapter;
            await s.finish(s.a, tempA);
            await expect(s.finish(s.b, tempB)).rejects.toThrow(/Migration stopped/);
            await s.settle(s.a, s.b);
        });

        it("the device with the earlier lock goes on although the other one never saw its lock", async () => {
            const s = await twoConverters();
            const tempA = (await s.start(s.a, true)) as CloudAdapter;
            await vi.advanceTimersByTimeAsync(10);
            const tempB = (await s.start(s.b, false)) as CloudAdapter;
            // Both upload; each into its own temporary folder
            await s.a.dev.sm.migrationService.runMigration(tempA, () => {});
            await s.b.dev.sm.migrationService.runMigration(tempB, () => {});
            await expect(s.b.dev.sm.migrationService.finalizeMigration(tempB)).rejects.toThrow(/Migration stopped/);
            await s.a.dev.sm.migrationService.finalizeMigration(tempA);
            s.a.dev.settings.e2eeEnabled = true;
            await s.settle(s.a, s.b);
        });
    });

    /** The app of the converting device stops during the conversion */
    describe("the converting device is closed during the conversion", () => {
        const HOUR = 60 * 60 * 1000;
        type Stage = "upload" | "before-swap" | "between-renames" | "after-swap";
        async function killed(stage: Stage, other: "runs" | "restarts" | "away" = "runs") {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("dir/two.md", "two\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);

            const svc = b.dev.sm.migrationService;
            const temp = (await svc.startMigration(PASSWORD)) as CloudAdapter;
            await svc.runMigration(temp, () => {});
            if (stage !== "upload") {
                // The app dies inside a step: that step never returns
                const never = new Promise<never>(() => {});
                const lock = b.dev.sm.vaultLockService;
                const rename = lock.renameFolder.bind(lock);
                let renames = 0;
                let reached!: () => void;
                const dead = new Promise<void>((r) => (reached = r));
                lock.renameFolder = async (id: string, name: string) => {
                    renames++;
                    if ((stage === "before-swap" && renames === 1) || (stage === "between-renames" && renames === 2)) {
                        reached();
                        return never;
                    }
                    return rename(id, name);
                };
                if (stage === "after-swap") {
                    b.dev.sm.baseAdapter.reset = () => {
                        reached();
                        throw new Error("app closed");
                    };
                }
                void svc.finalizeMigration(temp).catch(() => {});
                expect(await drive(dead, 600_000)).toBe("ok");
            }
            // The other device works on meanwhile
            await a.dev.userEdit("one.md", "one\nedited on A meanwhile\n");
            t.notices.A.length = 0;
            if (other === "restarts") await a.dev.restart();
            if (other !== "away") await t.sync(a.dev);
            expect(t.folderNames().filter((n) => n === "ContractVault").length, "no second vault folder").toBeLessThan(2);
            await b.dev.restart();
            return { t, a, b };
        }
        const finishTogether = async (s: Awaited<ReturnType<typeof killed>>, converted: boolean) => {
            const { t, a, b } = s;
            await t.sync(b.dev);
            if (converted) {
                expect(b.dev.settings.e2eeEnabled, "B follows its own conversion").toBe(true);
                await b.engine.unlockVault("LOCK", PASSWORD);
                await t.sync(a.dev);
                await a.engine.unlockVault("LOCK", PASSWORD);
            } else {
                expect(t.folderNames().filter((n) => n !== "ContractVault" && !n.startsWith(".vault-syncer-trash")), "nothing of the run is left").toEqual([]);
                expect(t.items().filter((i) => i.name === "migration.lock")).toEqual([]);
            }
            await b.dev.userCreate("after.md", "after\n");
            for (let i = 0; i < 3; i++) for (const x of [a, b]) await t.sync(x.dev);
            for (const x of [a, b]) await t.sync(x.dev, true);
            const want = { "one.md": "one\nedited on A meanwhile\n", "dir/two.md": "two\n", "after.md": "after\n" };
            expect(a.dev.userFiles()).toEqual(want);
            expect(b.dev.userFiles()).toEqual(want);
            expect(a.dev.syncErrors).toEqual([]);
            expect(b.dev.syncErrors).toEqual([]);
            expect(t.folderNames().filter((n) => n === "ContractVault")).toHaveLength(1);
            expect(t.folderNames().filter((n) => n.includes("Temp-Encrypted"))).toEqual([]);
            expect(Object.keys(t.vaultFiles()).filter((p) => / \(\d+\)\./.test(p))).toEqual([]);
            if (converted) {
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
                vi.setSystemTime(Date.now() + 2 * HOUR);
                for (let i = 0; i < 2; i++) for (const x of [b, a]) await t.sync(x.dev);
                expect(t.folderNames().filter((n) => n.includes("-Backup-")), "the old folder is cleaned up").toEqual([]);
                expect(a.dev.userFiles()).toEqual(want);
                expect(b.dev.userFiles()).toEqual(want);
            } else {
                // The vault is as it was, and can be converted afterwards
                await t.convert(b.dev);
                await t.sync(a.dev);
                await a.engine.unlockVault("LOCK", PASSWORD);
                for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                expect(a.dev.userFiles()).toEqual(want);
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            }
        };

        it("during the upload: the other device waits, the run is given up at the next start", async () => {
            const s = await killed("upload");
            expect(s.t.notices.A).toContain("noticeVaultConverting");
            await finishTogether(s, false);
        });

        it("right before the folders are swapped: the run is given up at the next start", async () => {
            const s = await killed("before-swap");
            await finishTogether(s, false);
        });

        it("between the two renames: the swap is completed at the next start", async () => {
            const s = await killed("between-renames");
            await finishTogether(s, true);
        });

        for (const other of ["restarts", "away"] as const) {
            it(`between the two renames, the other device ${other}: no empty vault folder takes the name`, async () => {
                const s = await killed("between-renames", other);
                if (other === "restarts") expect(s.t.notices.A).toContain("noticeVaultConverting");
                await finishTogether(s, true);
            });
        }

        it("between the two renames: a device new to the vault waits, too", async () => {
            const s = await killed("between-renames", "away");
            // (B is restarted, but has not synced yet: the vault's name is still free)
            const c = await s.t.make("C");
            await s.t.sync(c.dev);
            expect(s.t.notices.C).toContain("noticeVaultConverting");
            expect(s.t.folderNames().filter((n) => n === "ContractVault")).toEqual([]);
            await finishTogether(s, true);
            await s.t.sync(c.dev);
            await c.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 2; i++) await s.t.sync(c.dev);
            expect(c.dev.userFiles()).toEqual(s.a.dev.userFiles());
        });

        it("right after the swap: the converting device follows its own conversion", async () => {
            const s = await killed("after-swap");
            await finishTogether(s, true);
        });
    });

    /** Someone renames or deletes the vault's folder on the cloud by hand */
    describe("the vault folder is renamed or deleted by hand on the cloud", () => {
        for (const converted of [false, true]) {
            for (const change of ["renamed", "deleted"] as const) {
                for (const restartB of [false, true]) {
                    const title = `${converted ? "converted" : "plain"} vault, folder ${change}, the second device ${restartB ? "restarts" : "keeps running"}`;
                    it(title, async () => {
                        const t = await setup();
                        const a = await t.make("A");
                        const b = await t.make("B");
                        await a.dev.userCreate("one.md", "one\n");
                        await a.dev.userCreate("dir/two.md", "two\n");
                        for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                        if (converted) {
                            await t.convert(b.dev);
                            await t.sync(a.dev);
                            // (the unlock dialog reads the vault-lock from the cloud, and keeps
                            // it as this device's copy once the password opened it)
                            const opened = await a.dev.sm.vaultLockService.downloadLockFile();
                            await a.engine.unlockVault(opened, PASSWORD);
                            await a.dev.sm.vaultLockService.keepOpenedCopy(opened);
                            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                            // The old folder is checked and deleted
                            vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
                            for (let i = 0; i < 2; i++) for (const x of [b, a]) await t.sync(x.dev);
                        }
                        const folder = t.items().find((i) => i.name === "ContractVault" && i.mimeType.endsWith("folder"))!;
                        const other = driveAdapterOnFakeServer(t.server).adapter;
                        if (change === "renamed") await other.moveFile(folder.id, "Kept by hand", null, "outside");
                        else await t.remove(folder.id);

                        await a.dev.userEdit("one.md", "one\nedited on A\n");
                        await b.dev.userCreate("new.md", "new on B\n");
                        if (restartB) await b.dev.restart();
                        if (restartB && converted) await b.engine.unlockVault("LOCK", PASSWORD);
                        for (let i = 0; i < 4; i++) for (const x of [a, b]) await t.sync(x.dev);
                        for (const x of [a, b]) await t.sync(x.dev, true);
                        for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);

                        const want = { "one.md": "one\nedited on A\n", "dir/two.md": "two\n", "new.md": "new on B\n" };
                        expect(a.dev.userFiles()).toEqual(want);
                        expect(b.dev.userFiles()).toEqual(want);
                        expect(a.dev.syncErrors).toEqual([]);
                        expect(b.dev.syncErrors).toEqual([]);
                        expect(t.folderNames().filter((n) => n === "ContractVault")).toHaveLength(1);
                        // Everything is in the folder that carries the vault's name
                        expect(Object.keys(t.vaultFiles()).filter((p) => !p.startsWith(".obsidian/")).sort()).toEqual(Object.keys(want).sort());
                        if (converted) {
                            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
                            const lock = t.items().filter((i) => t.pathOf(i).startsWith("ContractRoot/ContractVault/") && i.name === "vault-lock.vault");
                            expect(lock, "the rebuilt folder says that it is converted").toHaveLength(1);
                        }
                    });
                }
            }
        }
    });

    /** The converting device leaves some files out of its own sync */
    describe("the converting device decides whether another device may still push into the old folder", () => {
        /**
         * B is the only device with a record when it converts. A, new to the
         * vault, began its first sync before B created the migration lock, and
         * sends while B is about to swap the folders.
         */
        async function firstSyncDuringConversion() {
            const t = await setup();
            const b = await t.make("B");
            await b.dev.userCreate("one.md", "one\n");
            for (let i = 0; i < 2; i++) await t.sync(b.dev);
            const a = await t.make("A");
            await a.dev.userCreate("from-a.md", "written on A before its first sync\n");
            const lock = b.dev.sm.vaultLockService;
            const rename = lock.renameFolder.bind(lock);
            let pushed = false;
            lock.renameFolder = async (id: string, name: string) => {
                if (!pushed) {
                    pushed = true;
                    // A's request read the migration lock before B created it
                    const aLock = a.dev.sm.vaultLockService;
                    const check = aLock.getMigrationLock.bind(aLock);
                    let first = true;
                    aLock.getMigrationLock = async () => {
                        if (first) {
                            first = false;
                            return null;
                        }
                        return check();
                    };
                    await t.sync(a.dev);
                    aLock.getMigrationLock = check;
                }
                return rename(id, name);
            };
            await t.convert(b.dev);
            return { t, a, b };
        }

        it("a device on its first sync is not lost when the old folder could be deleted at once", async () => {
            const { t, a, b } = await firstSyncDuringConversion();
            await t.sync(a.dev);
            await a.engine.unlockVault("LOCK", PASSWORD);
            vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
            for (let i = 0; i < 3; i++) for (const x of [a, b]) await t.sync(x.dev);
            const want = { "one.md": "one\n", "from-a.md": "written on A before its first sync\n" };
            expect(a.dev.userFiles()).toEqual(want);
            expect(b.dev.userFiles()).toEqual(want);
            expect(a.dev.syncErrors).toEqual([]);
            expect(b.dev.syncErrors).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
        });

        for (const when of ["running", "restarted"] as const) {
            it(`an edit of a device forgotten on the converting device is not lost (forgotten device ${when})`, async () => {
                const t = await setup();
                const a = await t.make("A");
                const b = await t.make("B");
                await a.dev.userCreate("one.md", "one\n");
                for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                await b.dev.sm.forgetDevice(a.dev.sm.deviceId);
                if (when === "restarted") await a.dev.restart();
                await a.dev.userEdit("one.md", "one\nedited on A\n");
                const lock = b.dev.sm.vaultLockService;
                const rename = lock.renameFolder.bind(lock);
                let pushed = false;
                lock.renameFolder = async (id: string, name: string) => {
                    if (!pushed) {
                        pushed = true;
                        // A's request read the migration lock before B created it
                        const aLock = a.dev.sm.vaultLockService;
                        const check = aLock.getMigrationLock.bind(aLock);
                        let first = true;
                        aLock.getMigrationLock = async () => {
                            if (first) {
                                first = false;
                                return null;
                            }
                            return check();
                        };
                        await t.sync(a.dev);
                        aLock.getMigrationLock = check;
                    }
                    return rename(id, name);
                };
                await t.convert(b.dev);
                await t.sync(a.dev);
                await a.engine.unlockVault("LOCK", PASSWORD);
                vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
                for (let i = 0; i < 3; i++) for (const x of [a, b]) await t.sync(x.dev);
                expect(a.dev.userFiles()).toEqual({ "one.md": "one\nedited on A\n" });
                expect(b.dev.userFiles()).toEqual({ "one.md": "one\nedited on A\n" });
                expect(a.dev.syncErrors).toEqual([]);
                expect(b.dev.syncErrors).toEqual([]);
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            });
        }

        it("a device record that cannot be read: the old folder is still deleted at once", async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            // A's record is there, but reading it fails when B converts
            const record = t.items().find((i) => t.pathOf(i).endsWith(`/${a.dev.sm.deviceId}.json`));
            expect(record, "A's record").toBeDefined();
            const base = b.dev.sm.baseAdapter as unknown as { downloadFile(id: string): Promise<ArrayBuffer> };
            const download = base.downloadFile.bind(base);
            base.downloadFile = async (id: string) => {
                if (id === record!.id) throw new Error("transient read failure");
                return download(id);
            };
            await t.convert(b.dev);
            base.downloadFile = download;
            expect(t.folderNames().filter((n) => n.includes("-Backup-")), "nothing arrived in it late").toEqual([]);
        });

        /**
         * A's sync read the locks before B created the migration lock. While it
         * sends, B converts the vault: `during` runs B's conversion at A's first
         * upload, which goes on afterwards (into the old folder, or nowhere).
         */
        type During = (s: { t: Awaited<ReturnType<typeof setup>>; a?: SimDevice; b: SimDevice; go: () => Promise<unknown> }) => Promise<unknown>;
        async function sendDuringConversion(during: During, at: string, what: "upload" | "delete" = "upload") {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("two.md", "two\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            if (what === "delete") await a.dev.userDelete(at);
            else {
                await a.dev.userEdit("one.md", "one\nedited on A\n");
                await a.dev.userCreate("late.md", "late\n");
            }
            const base = a.dev.sm.baseAdapter as unknown as { uploadFile: (...args: unknown[]) => Promise<unknown> };
            const upload = base.uploadFile.bind(base);
            const deletion = a.dev.sm.remoteDeletion;
            const remove = deletion.remove.bind(deletion);
            let first = true;
            base.uploadFile = async (...args: unknown[]) => {
                if (what !== "upload" || !first || args[0] !== at) return upload(...args);
                first = false;
                let result: unknown;
                await during({ t, b: b.dev, go: async () => (result = await upload(...args)) });
                return result;
            };
            deletion.remove = async (...args: Parameters<typeof deletion.remove>) => {
                if (what !== "delete" || !first || args[1].path !== at || args[2] !== "user-file") return remove(...args);
                first = false;
                await during({ t, a: a.dev, b: b.dev, go: () => remove(...args) });
            };
            const aLock = a.dev.sm.vaultLockService;
            const check = aLock.getMigrationLock.bind(aLock);
            aLock.getMigrationLock = async () => null;
            await vi.advanceTimersByTimeAsync(50);
            await drive(a.dev.startSync("manual-sync", false), 600_000);
            await drive(a.dev.transfersSettled(), 600_000);
            aLock.getMigrationLock = check;
            base.uploadFile = upload;
            deletion.remove = remove;
            expect(first, "A sent something").toBe(false);
            expect(t.folderNames().filter((n) => n.includes("-Backup-")), "the unencrypted old folder is gone").toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            a.dev.syncErrors.length = 0;
            await t.sync(a.dev);
            await a.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 3; i++) for (const x of [a, b]) await t.sync(x.dev);
            // (a conflict copy stays on the device that made it)
            const shared = (x: SimDevice) => Object.fromEntries(Object.entries(x.userFiles()).filter(([p]) => !isConflictCopyPath(p)));
            expect(shared(b.dev)).toEqual(shared(a.dev));
            expect(a.dev.syncErrors).toEqual([]);
            expect(b.dev.syncErrors).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            return { t, a, b };
        }

        for (const at of ["one.md", "late.md"]) it(`an upload sent after the old folder was deleted fails, and its device sends it again (${at})`, async () => {
            const { a } = await sendDuringConversion(async ({ t, b, go }) => {
                await t.convert(b);
                await go();
            }, at);
            expect(a.dev.userFiles(), "no copy").toEqual({ "one.md": "one\nedited on A\n", "two.md": "two\n", "late.md": "late\n" });
        });

        it("an edit that lands right before the kept old folder is cleaned up stays on its device as a copy", async () => {
            const { a } = await sendDuringConversion(async ({ t, b, go }) => {
                // The old folder is kept at the swap (something arrived late); B's
                // next sync cleans it up while A's upload is still on its way
                const release = t.holdCleanup(b);
                await t.convert(b, { keepOld: true });
                release();
                const svc = b.sm.migrationService as unknown as { markConversionCleaned: (skipped?: Record<string, string>) => Promise<void> };
                const real = svc.markConversionCleaned.bind(svc);
                svc.markConversionCleaned = async (skipped?: Record<string, string>) => {
                    await real(skipped);
                    await go();
                };
                await b.sm.migrationService.finishBackupCleanup();
                svc.markConversionCleaned = real;
            }, "one.md");
            const files = a.dev.userFiles();
            expect(Object.values(files), "A's edit is kept").toContain("one\nedited on A\n");
            expect(files["late.md"]).toBe("late\n");
        });

        it("an edit that lands right before the old folder is deleted stays on its device as a copy", async () => {
            const { a } = await sendDuringConversion(async ({ t, b, go }) => {
                const svc = b.sm.migrationService as unknown as { oldFolderUnchanged: (name: string) => Promise<boolean> };
                const real = svc.oldFolderUnchanged.bind(svc);
                svc.oldFolderUnchanged = async (name: string) => {
                    const unchanged = await real(name);
                    await go();
                    return unchanged;
                };
                await t.convert(b);
                svc.oldFolderUnchanged = real;
            }, "one.md");
            const files = a.dev.userFiles();
            expect(Object.values(files), "A's edit is kept").toContain("one\nedited on A\n");
            expect(files["late.md"]).toBe("late\n");
        });

        it("a deletion that lands right before the old folder is deleted still stands", async () => {
            const { a, b } = await sendDuringConversion(async ({ t, b, go }) => {
                const svc = b.sm.migrationService as unknown as { oldFolderUnchanged: (name: string) => Promise<boolean> };
                const real = svc.oldFolderUnchanged.bind(svc);
                svc.oldFolderUnchanged = async (name: string) => {
                    const unchanged = await real(name);
                    await go();
                    return unchanged;
                };
                await t.convert(b);
                svc.oldFolderUnchanged = real;
            }, "two.md", "delete");
            expect(a.dev.userFiles()).toEqual({ "one.md": "one\n" });
            expect(b.dev.userFiles()).toEqual({ "one.md": "one\n" });
        });

        it("a deletion that lands right before the kept old folder is cleaned up still stands", async () => {
            const { a, b } = await sendDuringConversion(async ({ t, b, go }) => {
                const release = t.holdCleanup(b);
                await t.convert(b, { keepOld: true });
                release();
                const svc = b.sm.migrationService as unknown as { markConversionCleaned: (skipped?: Record<string, string>) => Promise<void> };
                const real = svc.markConversionCleaned.bind(svc);
                svc.markConversionCleaned = async (skipped?: Record<string, string>) => {
                    await real(skipped);
                    await go();
                };
                await b.sm.migrationService.finishBackupCleanup();
                svc.markConversionCleaned = real;
            }, "two.md", "delete");
            expect(a.dev.userFiles()).toEqual({ "one.md": "one\n" });
            expect(b.dev.userFiles()).toEqual({ "one.md": "one\n" });
        });

        it("a note deleted right before the old folder is deleted and created again meanwhile is an edit", async () => {
            const { a, b } = await sendDuringConversion(async ({ t, a, b, go }) => {
                const svc = b.sm.migrationService as unknown as { oldFolderUnchanged: (name: string) => Promise<boolean> };
                const real = svc.oldFolderUnchanged.bind(svc);
                svc.oldFolderUnchanged = async (name: string) => {
                    const unchanged = await real(name);
                    await go();
                    await a!.userCreate("two.md", "two again\n");
                    return unchanged;
                };
                await t.convert(b);
                svc.oldFolderUnchanged = real;
            }, "two.md", "delete");
            expect(a.dev.userFiles()).toEqual({ "one.md": "one\n", "two.md": "two again\n" });
            expect(b.dev.userFiles()).toEqual({ "one.md": "one\n", "two.md": "two again\n" });
        });
    });

    /**
     * The cloud trash keeps a copy of every note deleted on a device. Copies
     * made before the conversion must not stay there as they were stored then.
     */
    describe("the cloud trash of a converted vault", () => {
        const TRASH = "ContractRoot/.vault-syncer-trash_ContractVault/";
        const trashFiles = (t: Awaited<ReturnType<typeof setup>>) =>
            t.items().filter((i) => !i.mimeType.endsWith("folder") && t.pathOf(i).startsWith(TRASH));

        for (const old of ["deleted at once", "kept"] as const) {
            it(`holds only converted copies once the old folder is gone (old folder ${old})`, async () => {
                const t = await setup();
                const a = await t.make("A");
                const b = await t.make("B");
                await a.dev.userCreate("one.md", "one\n");
                await a.dev.userCreate("gone.md", "gone\n");
                await a.dev.userCreate("dir/also-gone.md", "also gone\n");
                for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                await a.dev.userDelete("gone.md");
                await a.dev.userDelete("dir/also-gone.md");
                for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                expect(trashFiles(t), "copies of the deleted notes").toHaveLength(2);
                expect(trashFiles(t).every((i) => !decryptable(i.content ?? new Uint8Array()))).toBe(true);

                const release = old === "kept" ? t.holdCleanup(b.dev) : () => {};
                await t.convert(b.dev, { keepOld: old === "kept" });
                if (old === "kept") {
                    expect(t.folderNames().filter((n) => n.includes("-Backup-"))).toHaveLength(1);
                    release();
                    await t.sync(b.dev);
                }
                expect(t.folderNames().filter((n) => n.includes("-Backup-"))).toEqual([]);
                const after = trashFiles(t);
                expect(after.map((i) => t.pathOf(i).split("/").slice(3).join("/")).sort()).toEqual(["dir/also-gone.md", "gone.md"]);
                for (const i of after) expect(decryptable(i.content ?? new Uint8Array()), t.pathOf(i)).toBe(true);

                // A copy restored from the trash is a note of the converted vault like any other
                const trashed = await listTrash(b.dev.sm.adapter);
                const gone = trashed.find((f) => f.originalPath === "gone.md")!;
                expect(gone).toBeDefined();
                expect(await restoreFromTrash(b.dev.sm.adapter, gone)).toBe("gone.md");
                const restored = (await b.dev.sm.adapter.getFileMetadata("gone.md"))!;
                expect(decryptable(t.vaultFiles()["gone.md"])).toBe(true);
                expect(new TextDecoder().decode(await b.dev.sm.adapter.downloadFile(restored.id))).toBe("gone\n");
                await t.sync(a.dev);
                await a.engine.unlockVault("LOCK", PASSWORD);
                for (let i = 0; i < 3; i++) for (const x of [a, b]) await t.sync(x.dev);
                expect(a.dev.syncErrors).toEqual([]);
                expect(b.dev.syncErrors).toEqual([]);
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            });
        }

        it("a copy that could not be converted is converted at the next sync", async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("gone.md", "gone\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            await a.dev.userDelete("gone.md");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            const copy = trashFiles(t)[0];
            // Any adapter of the account (the trash has one of its own)
            const proto = Object.getPrototypeOf(trashAdapterOf(b.dev.sm.baseAdapter)!) as { downloadFile(id: string): Promise<ArrayBuffer> };
            const download = proto.downloadFile;
            let failing = true;
            const spy = vi.spyOn(proto, "downloadFile").mockImplementation(async function (this: unknown, id: string) {
                if (failing && id === copy.id) throw new Error("transient read failure");
                return download.call(this, id);
            });
            await t.convert(b.dev);
            expect(decryptable(trashFiles(t)[0].content ?? new Uint8Array()), "not converted yet").toBe(false);
            failing = false;
            spy.mockRestore();
            await t.sync(b.dev);
            expect(trashFiles(t)).toHaveLength(1);
            expect(decryptable(trashFiles(t)[0].content ?? new Uint8Array())).toBe(true);
        });

        it("a copy restored from the trash while it is converted is not deleted from the vault", async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("gone.md", "gone\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            await a.dev.userDelete("gone.md");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            const copy = trashFiles(t)[0];
            const svc = b.dev.sm.migrationService as unknown as { noteTrashDone: (done: Record<string, string>) => Promise<void> };
            const real = svc.noteTrashDone.bind(svc);
            let restored = false;
            svc.noteTrashDone = async (done: Record<string, string>) => {
                await real(done);
                if (restored) return;
                restored = true;
                // Restored on A between the conversion of the copy and the deletion of its old file.
                // The old vault folder is gone by now (like Drive, a move into it is a 404): the
                // restore goes into the vault folder that is there, as after A looks it up again.
                (a.dev.sm.adapter as unknown as { pathResolver: { reset(): void } }).pathResolver.reset();
                const trashed = await listTrash(a.dev.sm.adapter);
                await restoreFromTrash(a.dev.sm.adapter, trashed.find((x) => x.id === copy.id)!);
            };
            await t.convert(b.dev);
            svc.noteTrashDone = real;
            expect(restored).toBe(true);
            expect(t.items().some((i) => i.id === copy.id), "the restored file is still there").toBe(true);
            expect(trashFiles(t).every((i) => decryptable(i.content ?? new Uint8Array())), "the trash holds only converted copies").toBe(true);
        });

        it("a copy whose old file could not be deleted is not converted twice", async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            await a.dev.userCreate("gone.md", "gone\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            await a.dev.userDelete("gone.md");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            const copy = trashFiles(t)[0];
            const deletion = b.dev.sm.remoteDeletion;
            const remove = deletion.remove.bind(deletion);
            let failures = 2;
            deletion.remove = async (...args: Parameters<typeof deletion.remove>) => {
                if (args[1].id === copy.id && failures > 0) {
                    failures--;
                    throw new Error("transient delete failure");
                }
                return remove(...args);
            };
            await t.convert(b.dev);
            expect(trashFiles(t), "the old file and its converted copy").toHaveLength(2);
            await t.sync(b.dev);
            expect(trashFiles(t), "still the two").toHaveLength(2);
            await t.sync(b.dev);
            deletion.remove = remove;
            expect(trashFiles(t)).toHaveLength(1);
            expect(decryptable(trashFiles(t)[0].content ?? new Uint8Array())).toBe(true);
            await t.sync(b.dev);
            expect(trashFiles(t)).toHaveLength(1);
        });
    });

    describe("files the converting device leaves out by its own settings", () => {
        it("a late edit of such a file is brought over by the cleanup when its device never comes back", async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            b.dev.settings.exclusionPatterns = "private/**";
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("private/secret.md", "secret\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            await a.dev.userEdit("private/secret.md", "secret\nlate edit on A\n");
            await a.dev.userCreate("private/new.md", "new\n");
            const lock = b.dev.sm.vaultLockService;
            const rename = lock.renameFolder.bind(lock);
            let pushed = false;
            lock.renameFolder = async (id: string, name: string) => {
                if (!pushed) {
                    pushed = true;
                    const aLock = a.dev.sm.vaultLockService;
                    const check = aLock.getMigrationLock.bind(aLock);
                    aLock.getMigrationLock = async () => null;
                    await t.sync(a.dev);
                    aLock.getMigrationLock = check;
                }
                return rename(id, name);
            };
            await t.convert(b.dev);
            vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
            for (let i = 0; i < 2; i++) await t.sync(b.dev);
            expect(t.folderNames().filter((n) => n.includes("-Backup-"))).toEqual([]);
            const c = await t.make("C");
            await t.sync(c.dev);
            await c.engine.unlockVault("LOCK", PASSWORD);
            for (let i = 0; i < 3; i++) for (const x of [c, b]) await t.sync(x.dev);
            expect(c.dev.userFiles()).toEqual({
                "one.md": "one\n",
                "private/secret.md": "secret\nlate edit on A\n",
                "private/new.md": "new\n",
            });
            expect(Object.keys(b.dev.userFiles())).toEqual(["one.md"]);
            expect(b.dev.syncErrors).toEqual([]);
            expect(c.dev.syncErrors).toEqual([]);
            for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
        });

        /**
         * B leaves private/** out. A and C hold private/secret.md. A's sync read
         * the locks before B created the migration lock and sends `late` while
         * B is about to swap the folders.
         */
        async function lateLeftOut(late: (a: SimDevice) => Promise<void>) {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            const c = await t.make("C");
            b.dev.settings.exclusionPatterns = "private/**";
            await a.dev.userCreate("one.md", "one\n");
            await a.dev.userCreate("private/secret.md", "secret\n");
            for (let i = 0; i < 2; i++) for (const x of [a, b, c]) await t.sync(x.dev);
            expect(Object.keys(c.dev.userFiles()).sort()).toEqual(["one.md", "private/secret.md"]);
            await late(a.dev);
            const lock = b.dev.sm.vaultLockService;
            const rename = lock.renameFolder.bind(lock);
            let pushed = false;
            lock.renameFolder = async (id: string, name: string) => {
                if (!pushed) {
                    pushed = true;
                    const aLock = a.dev.sm.vaultLockService;
                    const check = aLock.getMigrationLock.bind(aLock);
                    aLock.getMigrationLock = async () => null;
                    await t.sync(a.dev);
                    aLock.getMigrationLock = check;
                }
                return rename(id, name);
            };
            await t.convert(b.dev);
            const follow = async (x: { dev: SimDevice; engine: { unlockVault(l: string, p: string): Promise<unknown> } }) => {
                await t.sync(x.dev);
                await x.engine.unlockVault("LOCK", PASSWORD);
                await t.sync(x.dev);
            };
            const cleanUp = async () => {
                vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
                for (let i = 0; i < 2; i++) await t.sync(b.dev);
                expect(t.folderNames().filter((n) => n.includes("-Backup-")), "the old folder is gone").toEqual([]);
            };
            const noErrors = () => {
                for (const x of [a, b, c]) expect(x.dev.syncErrors, x.dev.name).toEqual([]);
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            };
            return { t, a, b, c, follow, cleanUp, noErrors };
        }

        it("a late edit of such a file is kept as a copy when the vault changed it too before the cleanup", async () => {
            const s = await lateLeftOut((a) => a.userEdit("private/secret.md", "secret\nlate edit on A\n"));
            await s.follow(s.c);
            await s.c.dev.userEdit("private/secret.md", "secret\nedited on C\n");
            await s.t.sync(s.c.dev);
            await s.cleanUp();
            await s.follow(s.a);
            for (let i = 0; i < 3; i++) for (const x of [s.a, s.b, s.c]) await s.t.sync(x.dev);
            const files = s.a.dev.userFiles();
            expect(files["private/secret.md"]).toBe("secret\nedited on C\n");
            // (conflict copies stay on the device that holds the note)
            expect(Object.values(files), "the late edit is kept on its device").toContain("secret\nlate edit on A\n");
            expect(s.c.dev.userFiles()).toEqual({ "one.md": "one\n", "private/secret.md": "secret\nedited on C\n" });
            expect(Object.keys(s.b.dev.userFiles())).toEqual(["one.md"]);
            s.noErrors();
        });

        for (const back of ["follows after the cleanup", "never comes back"] as const) {
            it(`a late deletion of such a file is carried out by the cleanup (its device ${back})`, async () => {
                const s = await lateLeftOut((a) => a.userDelete("private/secret.md"));
                await s.follow(s.c);
                await s.cleanUp();
                const devices = back === "never comes back" ? [s.b, s.c] : [s.a, s.b, s.c];
                if (back !== "never comes back") await s.follow(s.a);
                for (let i = 0; i < 3; i++) for (const x of devices) await s.t.sync(x.dev);
                for (const x of devices.filter((d) => d !== s.b)) expect(x.dev.userFiles(), x.dev.name).toEqual({ "one.md": "one\n" });
                expect(Object.keys(s.t.vaultFiles()).filter((p) => p.startsWith("private/"))).toEqual([]);
                for (const x of devices) expect(x.dev.syncErrors, x.dev.name).toEqual([]);
            });
        }

        for (const holder of ["stays", "never comes back"] as const) {
            it(`are in the converted vault all the same (the device that holds them ${holder})`, async () => {
                const t = await setup();
                const a = await t.make("A");
                const b = await t.make("B");
                b.dev.settings.exclusionPatterns = "private/**";
                await a.dev.userCreate("one.md", "one\n");
                await a.dev.userCreate("private/secret.md", "secret\n");
                for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                expect(Object.keys(b.dev.userFiles())).toEqual(["one.md"]);

                await t.convert(b.dev);
                expect(decryptable(t.vaultFiles()["private/secret.md"]), "converted without being held here").toBe(true);
                expect(Object.keys(b.dev.userFiles()), "still left out on the converting device").toEqual(["one.md"]);
                await t.sync(b.dev);
                if (holder === "stays") {
                    await t.sync(a.dev);
                    await a.engine.unlockVault("LOCK", PASSWORD);
                    for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
                    expect(a.dev.userFiles()).toEqual({ "one.md": "one\n", "private/secret.md": "secret\n" });
                    expect(a.dev.syncErrors).toEqual([]);
                }
                // The old folder is checked and deleted
                vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
                for (let i = 0; i < 2; i++) await t.sync(b.dev);
                expect(t.folderNames().filter((n) => n.includes("-Backup-"))).toEqual([]);
                // A device new to the vault gets everything
                const c = await t.make("C");
                await t.sync(c.dev);
                await c.engine.unlockVault("LOCK", PASSWORD);
                for (let i = 0; i < 3; i++) for (const x of [c, b]) await t.sync(x.dev);
                expect(c.dev.userFiles()).toEqual({ "one.md": "one\n", "private/secret.md": "secret\n" });
                expect(Object.keys(b.dev.userFiles())).toEqual(["one.md"]);
                expect(b.dev.syncErrors).toEqual([]);
                expect(c.dev.syncErrors).toEqual([]);
                expect(Object.keys(t.vaultFiles()).filter((p) => / \(\d+\)\./.test(p))).toEqual([]);
                for (const [p, bytes] of Object.entries(t.vaultFiles())) expect(decryptable(bytes), p).toBe(true);
            });
        }
    });
});
