/**
 * Every way a device can lose access to the vault (the vault-lock missing or
 * damaged, the vault folder deleted or built anew, a wrong recovery code) and
 * the way back (formal/tla/VaultAccess.tla is the model of the same).
 * Several devices on one fake Drive, real sync code, an engine whose keys can
 * be told apart.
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

const PASSWORD = "pw";
let nextKey = 1;

/**
 * Engine with real key identity: the lock is "LOCK:<key>:<password>", the
 * ciphertext carries its key in the IV, and only that key decrypts it.
 */
export type KeyedEngine = ICryptoEngine & { key: number; lockVault(): void };
export function keyedEngine(): KeyedEngine {
    const engine = createMockEngine({
        async initializeNewVault(password: string) {
            engine.key = nextKey++;
            return `LOCK:${engine.key}:${password}`;
        },
        async unlockVault(blob: string, password: string) {
            const m = /^LOCK:(\d+):(.*)$/.exec(blob);
            if (!m || m[2] !== password) throw new Error("Invalid password");
            engine.key = Number(m[1]);
        },
        isUnlocked: () => engine.key !== 0,
        async updatePassword(password: string) {
            if (!engine.key) throw new Error("Locked");
            return `LOCK:${engine.key}:${password}`;
        },
        async exportRecoveryCode() {
            if (!engine.key) throw new Error("Locked");
            return `CODE:${engine.key}`;
        },
        async recoverFromCode(code: string, password: string) {
            const m = /^CODE:(\d+)$/.exec(code);
            if (!m) throw new Error("Invalid recovery code length.");
            engine.key = Number(m[1]);
            return `LOCK:${engine.key}:${password}`;
        },
        async encrypt(data: ArrayBuffer) {
            if (!engine.key) throw new Error("Locked");
            const plain = new Uint8Array(data);
            const ct = new Uint8Array(plain.byteLength + MOCK_TAG_SIZE);
            ct.set(plain, 0);
            ct.fill(0xdd, plain.byteLength);
            return { ciphertext: ct.buffer, iv: new Uint8Array(12).fill(engine.key) };
        },
        async decrypt(ciphertext: ArrayBuffer, iv: Uint8Array) {
            if (!engine.key) throw new Error("Locked");
            const ct = new Uint8Array(ciphertext);
            const n = ct.byteLength - MOCK_TAG_SIZE;
            const ok = n >= 0 && iv.every((b) => b === engine.key) && ct.subarray(n).every((b) => b === 0xdd);
            if (!ok) throw new DecryptionError("Decryption failed", "authentication");
            return ct.slice(0, n).buffer;
        },
    }) as KeyedEngine;
    engine.key = 0;
    engine.lockVault = () => {
        engine.key = 0;
    };
    /** A second engine holding a key: what the add-on's probes return */
    const holding = (key: number) => {
        const probe = keyedEngine();
        probe.key = key;
        return probe;
    };
    engine.isLockFormatValid = (blob: string) => /^LOCK:\d+:/.test(blob);
    engine.probeLock = async (blob: string, password: string) => {
        const m = /^LOCK:(\d+):(.*)$/.exec(blob);
        if (!m || m[2] !== password) throw new Error("Invalid password");
        return holding(Number(m[1]));
    };
    engine.probeRecoveryCode = async (code: string) => {
        const m = /^CODE:(\d+)$/.exec(code);
        if (!m) throw new Error("Invalid recovery code length.");
        return holding(Number(m[1]));
    };
    return engine;
}

interface DriveItem { id: string; name: string; parents: string[]; mimeType: string; content?: Uint8Array; trashed?: boolean }

export async function setup() {
    vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
        now: Date.UTC(2026, 0, 1),
    });
    const rng = new Rng(53);
    vi.spyOn(Math, "random").mockImplementation(() => rng.next());
    const server = new FakeDriveServer();
    const logs: string[] = [];
    const notices: Record<string, string[]> = {};
    const prompts: Record<string, number> = {};
    const make = async (name: string) => {
        const engine = keyedEngine();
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
            cloudView: () => driveAdapterOnFakeServer(server).adapter as unknown as CloudAdapter,
        });
        notices[name] = [];
        prompts[name] = 0;
        const wire = (d: SimDevice) => {
            d.sm.cryptoEngine = engine;
            const notify = d.sm.notify.bind(d.sm);
            d.sm.notify = async (key: string, ...rest: []) => {
                notices[name].push(key);
                return notify(key, ...rest);
            };
            d.sm.onVaultAccessRequired = async () => void prompts[name]++;
        };
        dev.onBoot = (d) => {
            engine.lockVault(); // the key lives in memory only
            wire(d);
        };
        wire(dev);
        await dev.init();
        return { dev, engine };
    };
    /** One sync; "ok" or what went wrong */
    const trySync = async (dev: SimDevice, trigger: "manual-sync" | "timer-sync" = "manual-sync") => {
        await vi.advanceTimersByTimeAsync(50);
        const r = await drive(dev.startSync(trigger, false), 600_000);
        await drive(dev.transfersSettled(), 600_000);
        return r;
    };
    const sync = async (dev: SimDevice) => expect(await trySync(dev)).toBe("ok");
    const items = () =>
        [...(server as unknown as { items: Map<string, DriveItem> }).items.values()].filter((i) => !i.trashed);
    const pathOf = (it: DriveItem): string => {
        const parent = items().find((x) => x.id === it.parents[0]);
        return parent ? `${pathOf(parent)}/${it.name}` : it.name;
    };
    const VAULT = "ContractRoot/ContractVault/";
    /** Key of each user file in the vault folder (0: plain) */
    const keysInVault = (): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const it of items()) {
            if (it.mimeType.endsWith("folder")) continue;
            const p = pathOf(it);
            if (!p.startsWith(VAULT)) continue;
            const rel = p.slice(VAULT.length);
            if (rel.endsWith("/vault-lock.vault") || rel === "migration.lock" || rel.startsWith(".obsidian/")) continue;
            const b = it.content ?? new Uint8Array();
            const enc = b.byteLength >= 12 + MOCK_TAG_SIZE && b.subarray(-MOCK_TAG_SIZE).every((x) => x === 0xdd) && b.subarray(0, 12).every((x) => x === b[0]);
            out[rel] = enc ? b[0] : 0;
        }
        return out;
    };
    const lockItem = () => items().find((i) => i.name === "vault-lock.vault" && pathOf(i).startsWith(VAULT));
    const vaultFolder = () => items().find((i) => i.name === "ContractVault" && i.mimeType.endsWith("folder"));
    const remove = async (id: string) => {
        await driveAdapterOnFakeServer(server).adapter.deleteFile(id);
    };
    const convert = async (dev: SimDevice) => {
        const svc = dev.sm.migrationService;
        const temp = await svc.startMigration(PASSWORD);
        await svc.runMigration(temp, () => {});
        await svc.finalizeMigration(temp);
        dev.settings.e2eeEnabled = true;
    };
    /** What the unlock dialog does */
    const unlock = async (x: { dev: SimDevice; engine: KeyedEngine }, password = PASSWORD) => {
        const blob = await x.dev.sm.vaultLockService.downloadLockFile();
        await x.engine.unlockVault(blob, password);
        await x.dev.sm.vaultLockService.keepOpenedCopy(blob);
    };
    type Dev = { dev: SimDevice; engine: KeyedEngine };
    /** The recovery screen: this device's copy goes back, checked against the vault's files first */
    const restoreCopy = async (x: Dev, password = PASSWORD): Promise<"restored" | "mismatch" | "none"> => {
        const lock = x.dev.sm.vaultLockService;
        const copy = await lock.loadCopy();
        if (!copy) return "none";
        const probe = await x.engine.probeLock!(copy, password);
        if ((await lock.checkKey(probe as never)) === "mismatch") return "mismatch";
        await lock.uploadLockFile(copy);
        await x.engine.unlockVault(copy, password);
        return "restored";
    };
    /** The recovery screen: a recovery code is written into the lock only when it opens the files */
    const recoverWithCode = async (x: Dev, code: string, password: string): Promise<"restored" | "mismatch"> => {
        const lock = x.dev.sm.vaultLockService;
        const check = await lock.checkKey((await x.engine.probeRecoveryCode!(code)) as never);
        if (check === "mismatch" || check === "plain") return "mismatch";
        await lock.uploadLockFile(await x.engine.recoverFromCode(code, password));
        return "restored";
    };
    /** Building the vault anew from this device's files (with the add-on, or without it) */
    const rebuild = async (x: Dev, target: "addon" | "plain", password: string | null = null) => {
        const svc = x.dev.sm.migrationService;
        const temp = await svc.startRebuild(target, password);
        await svc.runMigration(temp, () => {});
        await svc.finalizeMigration(temp);
        if (target === "plain") await x.dev.sm.followPlainVault();
    };
    /** Stop using the add-on (an unlocked device) */
    const stop = async (x: Dev) => {
        const svc = x.dev.sm.migrationService;
        const temp = await svc.startDecryption();
        await svc.runMigration(temp, () => {});
        await svc.finalizeMigration(temp);
        await x.dev.sm.followPlainVault();
    };
    return {
        server, make, trySync, sync, items, pathOf, keysInVault, lockItem, vaultFolder, remove, convert, unlock,
        restoreCopy, recoverWithCode, rebuild, stop, logs, notices, prompts,
    };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** Two devices on a converted vault, both unlocked and in step */
async function converted() {
    const t = await setup();
    const a = await t.make("A");
    const b = await t.make("B");
    await a.dev.userCreate("one.md", "one\n");
    await a.dev.userCreate("dir/two.md", "two\n");
    for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
    await t.convert(a.dev);
    await t.sync(b.dev);
    await t.unlock(b);
    for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
    return { t, a, b };
}

/** The files of a device as text, its user files only */
const filesOf = (dev: SimDevice) => dev.userFiles();

describe("the vault folder deleted on the cloud (R1)", () => {
    it("the recovery screen sees it; this device's copy brings the vault back as it was", async () => {
        const { t, a, b } = await converted();
        await t.remove(t.vaultFolder()!.id);
        await a.dev.restart();
        expect(await a.dev.sm.vaultLockService.inspectVault()).toEqual({ lock: "missing", data: "none", copy: true });

        expect(await t.restoreCopy(a)).toBe("restored");
        for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
        // The same key as before: the other device keeps working, nothing is asked of it
        expect(Object.values(t.keysInVault())).toEqual([a.engine.key, a.engine.key]);
        expect(b.engine.key).toBe(a.engine.key);
        expect(filesOf(b.dev)).toEqual(filesOf(a.dev));
        expect(t.notices.B).not.toContain("noticeVaultKeyChanged");
    });

    it("no copy, no code: building anew with a new password; the other device asks for it", async () => {
        const { t, a, b } = await converted();
        const oldKey = a.engine.key;
        await t.remove(t.vaultFolder()!.id);
        await a.dev.restart();
        await t.rebuild(a, "addon", "new-pw");
        await t.unlock(a, "new-pw");
        await t.sync(a.dev);
        const newKey = a.engine.key;
        expect(newKey).not.toBe(oldKey);
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([newKey]));

        // B still holds the old key: it stops, locks itself and asks for the new password
        await b.dev.userCreate("b.md", "b\n");
        await t.trySync(b.dev);
        expect(t.notices.B).toContain("noticeVaultKeyChanged");
        expect(b.engine.key).toBe(0);
        expect(Object.keys(t.keysInVault())).not.toContain("b.md");
        // Nothing written with the old key
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([newKey]));

        await t.unlock(b, "new-pw");
        for (let i = 0; i < 2; i++) for (const x of [b, a]) await t.sync(x.dev);
        expect(t.keysInVault()["b.md"]).toBe(newKey);
        expect(filesOf(a.dev)).toEqual(filesOf(b.dev));
    });
});

describe("the vault-lock written anew elsewhere with a key that does not open the files", () => {
    // External audit 2026-12-08 (C-03): reading the lock replaced this device's copy
    // with it, so the copy that still opened the vault was gone on every device
    // that read the lock afterwards.
    it("reading it keeps this device's copy; the copy brings the vault back", async () => {
        const { t, a, b } = await converted();
        const key = a.engine.key;
        await b.dev.sm.vaultLockService.uploadLockFile(`LOCK:${key + 7}:other-pw`);

        await a.dev.restart();
        const cloud = await a.dev.sm.vaultLockService.downloadLockFile();
        await expect(a.engine.unlockVault(cloud, PASSWORD)).rejects.toThrow("Invalid password");
        expect(await a.dev.sm.vaultLockService.loadCopy()).toBe(`LOCK:${key}:${PASSWORD}`);

        expect(await t.restoreCopy(a)).toBe("restored");
        expect(a.engine.key).toBe(key);
        expect(await a.dev.sm.vaultLockService.downloadLockFile()).toBe(`LOCK:${key}:${PASSWORD}`);
        for (let i = 0; i < 2; i++) await t.sync(a.dev);
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([key]));
    });
});

describe("the vault-lock missing, the files still there (R2)", () => {
    it("a device without the add-on mode stops once and says so, uploads nothing plain", async () => {
        const { t } = await converted();
        await t.remove(t.lockItem()!.id);
        const before = t.keysInVault();
        const c = await t.make("C");
        await c.dev.userCreate("c.md", "c\n");
        await t.trySync(c.dev);
        await t.trySync(c.dev);
        expect(t.notices.C.filter((k) => k === "noticeVaultLockMissing")).toHaveLength(1);
        expect(c.dev.settings.e2eeEnabled).toBe(true);
        expect(t.keysInVault()).toEqual(before);
    });

    it("a recovery code that does not open the files is refused; the right one brings the vault back", async () => {
        const { t, a, b } = await converted();
        const key = a.engine.key;
        await t.remove(t.lockItem()!.id);
        await a.dev.restart();
        expect(await a.dev.sm.vaultLockService.inspectVault()).toMatchObject({ lock: "missing", data: "encrypted" });

        expect(await t.recoverWithCode(a, `CODE:${key + 100}`, "new-pw")).toBe("mismatch");
        expect(t.lockItem()).toBeUndefined();
        expect(await t.recoverWithCode(a, `CODE:${key}`, "new-pw")).toBe("restored");
        expect(a.engine.key).toBe(key);
        for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
        expect(filesOf(a.dev)).toEqual(filesOf(b.dev));
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([key]));
    });

    it("an unlocked device puts its copy back when it syncs", async () => {
        const { t, a, b } = await converted();
        await t.remove(t.lockItem()!.id);
        await t.sync(b.dev);
        expect(t.lockItem()).toBeDefined();
        await a.dev.restart();
        await t.unlock(a);
        await t.sync(a.dev);
    });

    for (const how of ["converted", "rebuilt"] as const) {
        it(`the device that ${how} the vault puts its copy back too`, async () => {
            const { t, a, b } = await converted();
            if (how === "rebuilt") {
                await t.remove(t.vaultFolder()!.id);
                await a.dev.restart();
                await t.rebuild(a, "addon", "new-pw");
                await t.unlock(a, "new-pw");
            }
            // The converting device never looked the lock up since it wrote it
            for (let i = 0; i < 2; i++) await t.sync(a.dev);
            await t.remove(t.lockItem()!.id);
            await t.sync(a.dev);
            expect(t.lockItem()).toBeDefined();
            await b.dev.restart();
            await t.unlock(b, how === "rebuilt" ? "new-pw" : PASSWORD);
            expect(b.engine.key).toBe(a.engine.key);
        });
    }

    it("a damaged lock is moved to the cloud's trash with the old folder when the vault is built anew", async () => {
        const { t, a, b } = await converted();
        const oldFolder = t.vaultFolder()!.id;
        await t.remove(t.lockItem()!.id);
        await a.dev.restart();
        await t.rebuild(a, "addon", "new-pw");
        expect(t.server.trashBin.has(oldFolder)).toBe(true);
        expect(t.vaultFolder()!.id).not.toBe(oldFolder);
        await t.unlock(a, "new-pw");
        await t.sync(a.dev);
        await t.trySync(b.dev);
        expect(t.notices.B).toContain("noticeVaultKeyChanged");
    });
});

describe("a rebuild whose app stops in the middle of the swap", () => {
    it("is completed at the next start, and the old folder still goes to the trash", async () => {
        const { t, a } = await converted();
        const oldFolder = t.vaultFolder()!.id;
        await t.remove(t.lockItem()!.id);
        await a.dev.restart();
        const lock = a.dev.sm.vaultLockService;
        const rename = lock.renameFolder.bind(lock);
        let renames = 0;
        let stopped = false;
        lock.renameFolder = async (id: string, name: string) => {
            if (++renames === 2) {
                stopped = true;
                return new Promise<void>(() => {}); // the app is gone before the second rename
            }
            return rename(id, name);
        };
        const svc = a.dev.sm.migrationService;
        const temp = await svc.startRebuild("addon", "new-pw");
        await svc.runMigration(temp, () => {});
        void svc.finalizeMigration(temp);
        for (let i = 0; i < 50 && !stopped; i++) await vi.advanceTimersByTimeAsync(100);
        expect(stopped).toBe(true);
        expect(t.vaultFolder()).toBeUndefined();

        await a.dev.restart();
        await t.trySync(a.dev);
        expect(t.vaultFolder()).toBeDefined();
        await t.unlock(a, "new-pw");
        for (let i = 0; i < 2; i++) await t.sync(a.dev);
        expect(Object.keys(t.keysInVault()).sort()).toEqual(["dir/two.md", "one.md"]);
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([a.engine.key]));
        expect(t.server.trashBin.has(oldFolder)).toBe(true);
    });
});

describe("the vault made plain on another device (R3)", () => {
    it("an unlocked device stops, asks, and never puts its lock into the plain vault", async () => {
        const { t, a, b } = await converted();
        await t.remove(t.vaultFolder()!.id);
        await b.dev.restart();
        await t.rebuild(b, "plain");
        await t.sync(b.dev);
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([0]));

        await a.dev.userCreate("a.md", "a\n");
        await t.trySync(a.dev);
        // Told once; a manual sync tells it again, a timer sync does not
        await t.trySync(a.dev, "timer-sync");
        expect(t.lockItem()).toBeUndefined();
        expect(t.notices.A.filter((k) => k === "noticeVaultMadePlain")).toHaveLength(1);
        // Never on its own: the device keeps the add-on mode until the user chooses
        expect(a.dev.settings.e2eeEnabled).toBe(true);
        expect(Object.keys(t.keysInVault())).not.toContain("a.md");

        await a.dev.sm.followPlainVault();
        for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
        expect(t.keysInVault()["a.md"]).toBe(0);
        expect(filesOf(a.dev)).toEqual(filesOf(b.dev));
        expect(t.lockItem()).toBeUndefined();
    });

    it("stopping the add-on on one device: the other asks, then follows", async () => {
        const { t, a, b } = await converted();
        await t.stop(a);
        expect(a.dev.settings.e2eeEnabled).toBe(false);
        expect(a.engine.key).toBe(0);
        await t.sync(a.dev);
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([0]));
        expect(t.lockItem()).toBeUndefined();

        await t.trySync(b.dev);
        expect(t.notices.B).toContain("noticeVaultMadePlain");
        expect(b.dev.settings.e2eeEnabled).toBe(true);
        await b.dev.sm.followPlainVault();
        await b.dev.userCreate("b.md", "b\n");
        for (let i = 0; i < 2; i++) for (const x of [b, a]) await t.sync(x.dev);
        expect(t.keysInVault()["b.md"]).toBe(0);
        expect(filesOf(a.dev)).toEqual(filesOf(b.dev));
    });
});

describe("background transfers waiting while the vault changes elsewhere", () => {
    it("a large file waiting here never goes into the vault made plain before the user decides", async () => {
        const { t, a, b } = await converted();
        // A large file waits in B's background queue (on a mobile network)
        b.dev.settings.largeFileThresholdMB = 0.0001;
        b.dev.settings.deferLargeOnCellular = true;
        vi.stubGlobal("navigator", { onLine: true, connection: { type: "cellular" } });
        await b.dev.userCreate("big.md", "big ".repeat(200));
        await t.sync(b.dev);
        expect(Object.keys(t.keysInVault())).not.toContain("big.md");

        await t.stop(a);
        await t.sync(a.dev);
        // Back on Wi-Fi: the queue would go on after the sync stops for the choice
        vi.stubGlobal("navigator", { onLine: true });
        await t.trySync(b.dev);
        expect(t.notices.B).toContain("noticeVaultMadePlain");
        await t.trySync(b.dev, "timer-sync");
        expect(Object.keys(t.keysInVault())).not.toContain("big.md");
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([0]));

        await b.dev.sm.followPlainVault();
        for (let i = 0; i < 2; i++) for (const x of [b, a]) await t.sync(x.dev);
        expect(t.keysInVault()["big.md"]).toBe(0);
        expect(filesOf(a.dev)).toEqual(filesOf(b.dev));
        vi.unstubAllGlobals();
    });
});

describe("a device whose vault was empty", () => {
    for (const how of ["stopped", "rebuilt"] as const) {
        it(`still checks a replaced folder (${how} on another device)`, async () => {
            const t = await setup();
            const a = await t.make("A");
            const b = await t.make("B");
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            await t.convert(a.dev);
            await t.sync(b.dev);
            await t.unlock(b);
            for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
            expect(b.engine.key).toBe(a.engine.key);
            // Nothing of the vault in B's indexes (an empty vault, synced before)
            const sm = b.dev.sm as unknown as { localIndex: object; index: object };
            sm.localIndex = {};
            sm.index = {};

            if (how === "stopped") await t.stop(a);
            else {
                await t.rebuild(a, "addon", "new-pw");
                await t.unlock(a, "new-pw");
            }
            await a.dev.userCreate("a.md", "a\n");
            await t.sync(a.dev);
            const vaultKeys = new Set(Object.values(t.keysInVault()));
            // A note made here meanwhile: the first sync finds the new folder and
            // checks it before anything goes in (never with the old key)
            await b.dev.userCreate("b.md", "b\n");
            await t.trySync(b.dev);
            expect(t.notices.B).toContain(how === "stopped" ? "noticeVaultMadePlain" : "noticeVaultKeyChanged");
            expect(t.notices.B).not.toContain("noticeE2EEDecryptFailed");
            await t.trySync(b.dev, "timer-sync");
            expect(Object.keys(t.keysInVault())).not.toContain("b.md");
            expect(new Set(Object.values(t.keysInVault()))).toEqual(vaultKeys);
        });
    }
});

describe("the vault built anew with a new key elsewhere (R4)", () => {
    it("a device with the old key stops once, locks itself and uploads nothing", async () => {
        const { t, a, b } = await converted();
        await t.remove(t.vaultFolder()!.id);
        await b.dev.restart();
        await t.rebuild(b, "addon", "new-pw");
        await t.unlock(b, "new-pw");
        await b.dev.userCreate("b.md", "b\n");
        await t.sync(b.dev);
        const newKey = b.engine.key;

        await a.dev.userCreate("a.md", "a\n");
        await t.trySync(a.dev);
        await t.trySync(a.dev);
        expect(t.notices.A.filter((k) => k === "noticeVaultKeyChanged")).toHaveLength(1);
        expect(a.engine.key).toBe(0);
        expect(Object.keys(t.keysInVault())).not.toContain("a.md");
        expect(new Set(Object.values(t.keysInVault()))).toEqual(new Set([newKey]));

        await t.unlock(a, "new-pw");
        for (let i = 0; i < 2; i++) for (const x of [a, b]) await t.sync(x.dev);
        expect(t.keysInVault()["a.md"]).toBe(newKey);
        expect(filesOf(a.dev)).toEqual(filesOf(b.dev));
    });
});
