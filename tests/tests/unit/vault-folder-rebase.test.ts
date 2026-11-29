/**
 * @file Vaultフォルダ置換後のインデックス再基準化（rebaseOntoVaultFolder）のユニットテスト
 *
 * @description
 * 変換後にクラウド側で変更されたファイルの基準版が、新フォルダの履歴上に存在する
 * ハッシュ（変換時のアップロード版）で記録されることを検証する。
 * 旧フォルダのハッシュで記録すると、マージ時に基準版が見つからず競合コピーになる。
 */
import { describe, it, expect } from "vitest";
import {
    conversionBaseOf,
    parseConversionBase,
    rebaseOntoVaultFolder,
} from "../../../src/sync-manager/vault-folder";
import type { LocalFileIndex } from "../../../src/sync-manager/types";

const synced = (fileId: string, hash: string): LocalFileIndex[string] =>
    ({ fileId, hash, plainHash: hash, ancestorHash: hash, mtime: 1, size: 1, lastAction: "pull" }) as LocalFileIndex[string];

describe("rebaseOntoVaultFolder: base of a file changed in the vault since", () => {
    const old = { "open-data.json": synced("old-id", "p0") };
    // Converted as p0 (cloud hash c0), changed there since to p1 (cloud hash c1)
    const remote: LocalFileIndex = {
        "open-data.json": { fileId: "new-id", hash: "c1", plainHash: "p1", mtime: 2, size: 1 } as LocalFileIndex[string],
    };

    it("takes the converted version's cloud hash as the base", async () => {
        const base = parseConversionBase(
            JSON.stringify(
                conversionBaseOf(
                    { "open-data.json": { ...remote["open-data.json"], hash: "c0", plainHash: "p0" } },
                    {},
                    {},
                    {},
                    false,
                ),
            ),
        );
        const ctx = { index: structuredClone(old), localIndex: structuredClone(old) };
        const r = await rebaseOntoVaultFolder(ctx, remote, base);
        expect(r.changed).toBe(1);
        expect(ctx.localIndex["open-data.json"]).toMatchObject({ fileId: "new-id", hash: "c0", ancestorHash: "c0", plainHash: "p0" });
    });

    it("also finds an earlier upload of the conversion replaced before the swap", async () => {
        const base = conversionBaseOf(
            { "open-data.json": { ...remote["open-data.json"], hash: "c9", plainHash: "p9" } },
            {},
            {},
            {},
            false,
            { "open-data.json": { p0: "c0" } },
        );
        const ctx = { index: structuredClone(old), localIndex: structuredClone(old) };
        await rebaseOntoVaultFolder(ctx, remote, parseConversionBase(JSON.stringify(base)));
        expect(ctx.localIndex["open-data.json"]?.ancestorHash).toBe("c0");
    });

    it("keeps the old folder's hash when the conversion never uploaded that version", async () => {
        const ctx = { index: structuredClone(old), localIndex: structuredClone(old) };
        await rebaseOntoVaultFolder(ctx, remote, conversionBaseOf({}, {}, {}, {}, false, { "open-data.json": { p5: "c5" } }));
        expect(ctx.localIndex["open-data.json"]).toMatchObject({ fileId: "new-id", hash: "p0", ancestorHash: "p0" });
    });
});
