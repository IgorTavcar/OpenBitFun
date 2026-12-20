export const nativeComponentNames = [
  "Button", "Disclosure", "Field", "Icon", "Input", "KeyHint", "Listbox", "Radio", "SearchField",
  "SegmentedControl", "Select", "StatusPill", "Switch", "TabGroup", "Textarea",
] as const;

export type NativeComponentName = typeof nativeComponentNames[number];

export function nativeComponentName(slug: string): NativeComponentName | undefined {
  return nativeComponentNames.find(name => name.toLowerCase() === slug.toLowerCase());
}
