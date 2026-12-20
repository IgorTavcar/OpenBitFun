export const coreReferenceNames = [
  "ActionCard", "ActionItem", "ActivityItem", "Alert", "Avatar", "Card", "Checkbox", "Disclosure", "Empty", "Field", "FieldGroup",
  "IconButton", "Input", "KeyHint", "LauncherButton", "Listbox", "LoadingState", "NumberBadge", "NumberInput", "PageHeader", "Radio",
  "SearchField", "Select", "Spinner", "StatusPill", "Switch", "Textarea",
] as const;

const coreNames = new Set<string>(coreReferenceNames);
const motionNames = new Set(["RollingText", "ShimmerText", "ThinkingIndicator", "VoiceCallPanel"]);

export const isCoreReference = (name: string) => coreNames.has(name);
export const isMotionReference = (name: string) => motionNames.has(name);
