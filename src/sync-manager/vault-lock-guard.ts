import type { SyncContext } from "./context";
import { VaultConvertedError, VaultKeyChangedError, VaultMadePlainError } from "./vault-folder";

/**
 * The vault folder was replaced by another one: before anything of this device
 * goes into it, it must be one this device can use as it is. Throws when it is
 * not (the sync stops, and nothing waiting here goes into it).
 */
export async function checkNewVaultFolder(ctx: SyncContext): Promise<void> {
    // A converted vault this device has not unlocked: its files cannot be read as
    // they are. The sync stops here, and the check before the next sync finds the
    // vault-lock and asks for it.
    if (!ctx.e2eeEnabled && (await ctx.vaultLockService?.checkForLockFile())) {
        throw new VaultConvertedError();
    }
    if (!ctx.e2eeEnabled) return;
    await checkAddonVaultFolder(ctx);
    // A converted vault whose folder was deleted or renamed by hand is rebuilt by
    // the devices; the lock went with the old folder
    if (!ctx.vaultLockService?.restoreLockFileIfMissing) return;
    const lock = await ctx.vaultLockService.restoreLockFileIfMissing();
    if (lock === "restored") {
        await ctx.log("[Vault Folder] The new folder had no vault-lock: restored it from this device's copy.", "warn");
    } else if (lock === "lost") {
        throw new Error(
            "The cloud vault folder was replaced by one without a vault-lock, and this device holds no copy of it. Nothing is uploaded: open the add-on's settings on a device that was unlocked before.",
        );
    }
}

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
