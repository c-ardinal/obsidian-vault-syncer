import type { SyncContext } from "./context";
import { VaultKeyChangedError, VaultMadePlainError } from "./vault-folder";

/**
 * The vault folder was replaced and this device uses the add-on: before its
 * copy of the vault-lock goes into the new folder, or anything is uploaded
 * there, the new folder must be one this key opens.
 * - a vault without the add-on (made so on another device, or built anew there
 *   without it): nothing goes in, the user decides (VaultMadePlainError). A
 *   device never stops using the add-on on its own: deleting the vault-lock on
 *   the cloud would otherwise be enough to make every device upload plain notes.
 * - a vault of another key (built anew with a new password on another device):
 *   this device locks itself and asks for the password (VaultKeyChangedError).
 *   Uploading with the old key would leave files no device can open.
 */
export async function checkAddonVaultFolder(ctx: SyncContext): Promise<void> {
    const lock = ctx.vaultLockService;
    if (!lock?.checkKey || !ctx.cryptoEngine?.isUnlocked()) return;
    const found = await lock.checkKey(ctx.cryptoEngine);
    if (found === "plain") throw new VaultMadePlainError();
    if (found === "mismatch") {
        ctx.cryptoEngine.lockVault?.();
        throw new VaultKeyChangedError();
    }
}

/**
 * The vault-lock was removed from the cloud (by hand, or by a tool) while this
 * device has the vault open: its copy goes back, so that devices which start
 * later can still unlock. Only into a vault this key opens: the lock also goes
 * when another device stops using the add-on or builds the vault anew, and a
 * lock in such a vault would make it look encrypted again.
 * Returns what was done.
 */
export async function restoreRemovedLock(ctx: SyncContext): Promise<"restored" | "kept" | "skipped"> {
    const lock = ctx.vaultLockService;
    if (!ctx.e2eeEnabled || !lock?.checkKey || !lock.restoreLockFileIfMissing || !ctx.cryptoEngine?.isUnlocked()) {
        return "skipped";
    }
    if ((await lock.checkKey(ctx.cryptoEngine)) !== "match") return "skipped";
    const done = await lock.restoreLockFileIfMissing();
    if (done !== "restored") return "kept";
    await ctx.log("[Vault Lock] The vault-lock was removed from the cloud: restored it from this device's copy.", "warn");
    return "restored";
}
