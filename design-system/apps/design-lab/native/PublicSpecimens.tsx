import { publicSpecimens } from "../../../packages/nsh-ui/preview/PublicSpecimens";
import type { SpecimenLabels } from "../../../packages/nsh-ui/preview/SpecimenLabels";
import type { MessageKey } from "../src/i18n/messages";
import type { LabTranslate } from "../src/nativeLabContract";

const labelKeys = {
  appearance: "components.preview.appearance",
  assistant: "components.preview.assistant",
  back: "voice.preview.back",
  cancel: "components.preview.modalCancel",
  close: "components.preview.close",
  confirm: "components.preview.modalSave",
  description: "components.preview.appearanceDescription",
  empty: "detail.option.empty",
  endCall: "voice.preview.end",
  local: "components.preview.composerDevice",
  menu: "components.preview.menuLabel",
  mute: "voice.preview.mute",
  notifications: "components.preview.notifications",
  open: "detail.option.open",
  project: "components.preview.inputLabel",
  remove: "components.preview.confirmDelete",
  search: "components.preview.searchLabel",
  session: "components.preview.session",
  settings: "components.preview.settings",
  submit: "components.preview.composerSend",
  unmute: "voice.preview.unmute",
} as const satisfies Record<keyof SpecimenLabels, MessageKey>;

type PublicSpecimenName = keyof typeof publicSpecimens;

export function hasPublicSpecimen(name: string): name is PublicSpecimenName {
  return Object.hasOwn(publicSpecimens, name);
}

export function PublicSpecimen(props: { name: PublicSpecimenName; t: LabTranslate }) {
  const labels = Object.defineProperties({} as SpecimenLabels, Object.fromEntries(
    Object.entries(labelKeys).map(([name, key]) => [name, { enumerable: true, get: () => props.t(key) }]),
  ));
  return publicSpecimens[props.name](labels);
}
