import { App, Modal, Setting } from "obsidian";
import { t } from "../i18n";

export type VaultMadePlainChoice = "follow" | "reapply" | "later";

/**
 * The cloud vault no longer uses the add-on (changed on another device) and
 * this device still does. A device never follows that on its own: removing
 * the add-on's file on the cloud would otherwise switch every device over.
 * The user chooses here.
 */
export class VaultMadePlainModal extends Modal {
    private result: VaultMadePlainChoice = "later";
    private resolve: ((choice: VaultMadePlainChoice) => void) | null = null;

    constructor(app: App, private readonly canReapply: boolean) {
        super(app);
    }

    ask(): Promise<VaultMadePlainChoice> {
        return new Promise((resolve) => {
            this.resolve = resolve;
            this.open();
        });
    }

    onOpen(): void {
        const { contentEl } = this;
        this.setTitle(t("vaultMadePlainTitle"));
        contentEl.createEl("p", { text: t("vaultMadePlainDesc") });
        const choose = (choice: VaultMadePlainChoice) => {
            this.result = choice;
            this.close();
        };
        new Setting(contentEl)
            .setName(t("vaultMadePlainFollow"))
            .setDesc(t("vaultMadePlainFollowDesc"))
            .addButton((btn) => btn.setButtonText(t("vaultMadePlainFollow")).setCta().onClick(() => choose("follow")));
        if (this.canReapply) {
            new Setting(contentEl)
                .setName(t("vaultMadePlainReapply"))
                .setDesc(t("vaultMadePlainReapplyDesc"))
                .addButton((btn) => btn.setButtonText(t("vaultMadePlainReapply")).onClick(() => choose("reapply")));
        }
        new Setting(contentEl)
            .setName(t("vaultMadePlainLater"))
            .setDesc(t("vaultMadePlainLaterDesc"))
            .addButton((btn) => btn.setButtonText(t("vaultMadePlainLater")).onClick(() => choose("later")));
    }

    onClose(): void {
        this.contentEl.empty();
        this.resolve?.(this.result);
        this.resolve = null;
    }
}
