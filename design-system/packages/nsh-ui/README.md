# OpenBitFun NSH component library

The package owns the shared controls, artwork, and interaction patterns of the native `openbitfun-rs` interface. Desktop, mobile, and the browser workbench use the same product views. The browser launcher, public MiniApp Market, Playbook, and Design Lab use the package directly. Use `UiTheme` with resolved `@openbitfun/design-tokens` and `@openbitfun/theme-openbitfun` values, or the host’s appearance provider.

```tsx
import { Button, UiTheme } from "@openbitfun/nsh-ui";

<UiTheme.Provider value={appearance}>
  <Button label="Open workspace" onPress={openWorkspace} />
</UiTheme.Provider>
```

The `mobile`, `flow-chat`, `brand`, `conversation`, and `color-picker` subpaths expose shared components. `registry` maps names to executable NSH components. The `catalog` subpath exposes their metadata to Design Lab and other tooling that runs without the NSH runtime. The package owns overlay placement, dismissal, focus, and rendering. Hosts supply localized copy, platform capabilities, view models, and callbacks for product actions.

NSH bundles images imported inside the app directory. For the two raster brand components, import the canonical images in the app and pass them with `source` or through `UiTheme.artwork`. Both images are included in the distribution’s `artwork` directory. The package renders the outline mark using the shared vector geometry when the raster artwork is unavailable.

Run the design-system check from the repository root.

```sh
pnpm run design-system:check
```

The build checks the catalog against the NSH registry, verifies the generated vector artwork, and compiles the NSH component preview. The portable TSX package and the catalog manifest are in `dist/package`. The compiled native preview is in `dist/preview`. Design Lab provides localized, interactive specimens for visual inspection.
