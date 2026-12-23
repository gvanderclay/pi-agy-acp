import { defineFacet, type InputOf, Translations } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine, InputRow, type MakeProps, NeurologyIcon, requestForm, RowList, RowNote, thingPage, type ThingSettingsProps,
	useAction, useMakeState, useMe, useMessages, useMessageText, useWorkspace, ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { useState } from "react";
import { ReadApproval } from "./approval-contract.ts";
import { AgyProvider } from "./contract.ts";
import { messages } from "./messages.ts";

const read = ["setup", "info", "models", "modelsRefreshedAt"] as const;

export default defineFacet((_host, self) => {
	thingPage(self, AgyProvider, {
		title: messages.message("title"),
		icon: NeurologyIcon,
		views: [],
		configuration: true,
		make: { component: Make },
		settings: { component: Settings, read },
	});
	requestForm(self, ReadApproval);
	self.contribute(Translations, messages.translations);
});

function Make({ workspace, blocked, onState }: MakeProps<InputOf<typeof AgyProvider>>) {
	const { t } = useMessages(messages);
	const me = useMe();
	const place = useWorkspace(workspace, ["info"]);
	const info = place.kind === "ready" ? place.held.data.info : undefined;
	const privateSession = me?.kind === "person" && me.owner && info?.kind === SessionWorkspace.name && info.present && info.private;
	// Explicit trust only. Do not prefill from an agent's Make request.
	const [folder, setFolder] = useState("");
	useMakeState(onState, () => {
		if (!privateSession) return { kind: "missing", line: t("privateOnly") };
		if (!folder.startsWith("/") || folder === "/" || folder.trim() !== folder) {
			return { kind: "missing", line: t("badFolder") };
		}
		return { kind: "ready", name: t("title"), input: { folder } };
	}, [folder, privateSession, t]);
	if (!privateSession) return null;
	return (
		<div inert={blocked}>
			<RowNote>{t("manual")}</RowNote>
			<RowList>
				<InputRow label={t("folder")} onChange={setFolder} value={folder} />
			</RowList>
			<RowNote>{t("trust")}</RowNote>
		</div>
	);
}

function Settings({ held, readOnly }: ThingSettingsProps<typeof AgyProvider, typeof read>) {
	const { t } = useMessages(messages);
	const text = useMessageText();
	const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
	const action = useAction(held.can.manage);
	const { setup, models, info, modelsRefreshedAt } = held.data;
	if (setup === null) return <RowNote>{t("blocked")}</RowNote>;
	return (
		<>
			<RowList>
				<ValueRow label={t("folder")} value={setup.folder} />
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					refresh={refresh && { run: () => void action.run((ctx) => refresh({}, ctx)), pending: action.pending }}
				/>
			</RowList>
			<ErrorLine text={setup.problem ? text(setup.problem) : action.error} />
			{modelsRefreshedAt.kind === "never" ? <RowNote>{t("baseline")}</RowNote> :
				setup.problem && <RowNote>{t("stale")}</RowNote>}
			<RowNote>{t("refresh")}</RowNote>
			<RowNote>{t("login")}</RowNote>
			<code style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap", userSelect: "all" }}>{setup.login}</code>
		</>
	);
}
