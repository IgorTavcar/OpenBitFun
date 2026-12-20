import type { JSX } from "nsh";

export const specimenLabels = {
  appearance: "Appearance",
  assistant: "AI Assistant",
  back: "Back",
  cancel: "Cancel",
  close: "Close",
  confirm: "Confirm",
  description: "Interface language and visual appearance",
  empty: "No results",
  endCall: "End call",
  local: "Local workspace",
  menu: "Session menu",
  mute: "Mute",
  notifications: "Notifications",
  open: "Open",
  project: "Project name",
  remove: "Remove",
  search: "Search",
  session: "Session",
  settings: "Settings",
  submit: "Submit",
  unmute: "Unmute",
} as const;

export type SpecimenLabels = Record<keyof typeof specimenLabels, string>;
export type SpecimenRenderer = (labels: SpecimenLabels) => JSX.Element;
