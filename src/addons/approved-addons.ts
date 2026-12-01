/**
 * Add-ons Vault Syncer is willing to install.
 *
 * An add-on is distributed separately as a zip package (see addon-package.ts).
 * Vault Syncer never downloads it: the user downloads the package and picks it.
 * Every file in the package is pinned by SHA-256 here, so a package is only
 * accepted if it is byte-for-byte the reviewed release. Updating an add-on
 * (code, version or terms) therefore needs a matching Vault Syncer release:
 * copy the hashes printed by the add-on's `npm run build`, and set `source`
 * to the add-on commit that was built.
 *
 * Display text for an add-on (name, description, terms) lives inside its
 * package, not here.
 */
export interface ApprovedAddon {
    /** Must equal `id` in the package's addon.json. */
    id: string;
    /** How Vault Syncer activates the entry file. */
    kind: "crypto-engine";
    /** Where the entry file is saved, relative to the plugin folder. */
    installAs: string;
    /** Page where users download the package themselves. */
    downloadUrl: string;
    /**
     * Where the pinned files come from: the add-on's repository and the commit
     * whose build gives exactly `files`. The automated checks build the package
     * from it (e2e/prepare-approved-addon.mjs) instead of downloading a release,
     * and fail when the build and `files` differ. Change it together with `files`.
     */
    source?: { repo: string; commit: string };
    /** SHA-256 (hex) of every file the package must contain, by file name. */
    files: Record<string, string>;
    /**
     * SHA-256 of the entry file from earlier approved releases. Such a file is
     * still refused, but the user is told to update instead of being warned
     * about a failed check. When you pin a new release, move the old entry
     * hash here.
     */
    retiredEntryHashes?: string[];
}

export const APPROVED_ADDONS: ApprovedAddon[] = [
    {
        id: "vault-syncer-e2ee-engine",
        kind: "crypto-engine",
        installAs: "e2ee-engine.js",
        downloadUrl: "https://github.com/c-ardinal/obsidian-vault-syncer-e2ee-engine/releases/latest",
        source: {
            repo: "c-ardinal/obsidian-vault-syncer-e2ee-engine",
            // 0.19.5
            commit: "a35297bb52c2a5af1941a70a83a3a2dfe93e4c31",
        },
        files: {
            "addon.json": "228ed4599a58a1dda7254096ba70c10804d3446d66509517aa1a913fd52db872",
            "e2ee-engine.js": "41223ea76a57ed946dc9b84c4534a8b5b311a3cbeb22fa755314c7e8dfeb4c86",
            "TERMS.md": "4564d252779846a42df3b5636e7ba0128dd895a6dd8c1e09359f6d6f611f9f7c",
            "TERMS_ja.md": "a160500b6276ae7048e21320d3c694e23e3d69fb5790d5a167553df300e7b599",
        },
        retiredEntryHashes: [
            // 0.19.4
            "17569fddf00f885d050e63f07839cb3d01b1e9e6a4197fbfc2bd88983e049ece",
            // 0.19.3
            "d3fd03d325b5d85c4da2bd279365373f2c95465c6b63dd2fbbdbbd8ececa32d9",
            // 0.19.2
            "6f112253403a2e575a51eec087411de8dceb2b534d9008da13315a678144391d",
            // 0.19.0
            "9b0c2d618892f80921261b774f9fd88de0c26df9ed17ea82a4225d7429aca83d",
            // 0.18.0
            "115c3307aee64b9c903495dbc6187864c7ef7ff3d5565f5c8ba803bc0382f588",
            // 0.17.1
            "9874a1b6356ec367715b233868cf3f294bd9eb4168fba19a63ae7715022a461e",
            // 0.17.0
            "fc3525012589fee6fca63fe06219b6baddcfdc6bb83a0c35b2dc9af7d285e23c",
            // 0.16.0
            "e2b6e3758b768d4dbc2fe896e5830c3cec5bf8d8fd786992f35737661190fa06",
            // earlier releases
            "0d24c256338beeb31c9aad1dd674bc4559e12caa5f2ba31f85896b5cfe107310",
            "ab485f5f80f1b0e8226b9d59ab571463b97e7a326b36eed2b68fc904093fc71b",
            "b4744eb21b7a33e879acb9b26b2db62894911fc869a892c4961912aebb6e083c",
            "b59efbdf2574d545ff359e3598c157969d1ea57e4be3c0138645f3388f0a7cd0",
            "c08b6d879f5a729dc7eefbdb7425d545b2526332c29ae82d3e86e1ef08f71b32",
            "ceb308f41e3660254de0a678059b41ca877fee457a244e13a214bd6305c2b965",
            "e8bea90180efdbc5f109510c3ce4f64cbcbcf459375ab20bd669ee63b68dd1f8",
            "f62d9a9d2f82ffa1672c091fdf1d82fc171dca2c532491ce2e8b8322c6bed815",
        ],
    },
];
