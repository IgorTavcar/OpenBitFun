import type { ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import { isCoreReference, isMotionReference } from "../src/coreReferenceNames";
import { getInitialPreviewState } from "../src/preview/componentPresentation";
import type { LabAppearance, NativeLabState } from "../src/nativeLabContract";
import type { LabNavigationProps } from "./chrome";
import { ComplexPreview, ComplexReference } from "./ComplexPreviews";
import { CorePreview, CoreReference } from "./CorePreviews";
import { FlowPreview, FlowReference } from "./FlowReference";
import { CatalogIcon, IconReference } from "./IconReference";
import { MobilePreview, MobileReference } from "./MobilePreviews";
import { BrandReferenceSample, MotionSample } from "./MotionPreviews";
import { ReferenceWorkbench } from "./ReferenceWorkbench";
import { hasWorkspaceControlSample, WorkspaceControlSample } from "./WorkspaceControls";
import { hasPublicSpecimen, PublicSpecimen } from "./PublicSpecimens";

type Props = { meta: ComponentMeta; nav: LabNavigationProps; locale: NativeLabState["locale"] };

export function CatalogReference(props: Props & { appearance: LabAppearance }) {
  const { meta, nav, locale, appearance } = props;
  const name = meta.name;
  if (hasPublicSpecimen(name)) return <ReferenceWorkbench meta={meta} nav={nav} appearance={appearance}
    code={'import { ' + name + ' } from "@openbitfun/nsh-ui";'}
    render={() => <PublicSpecimen name={name} t={nav.t} />} />;
  if (hasWorkspaceControlSample(name)) return <ReferenceWorkbench meta={meta} nav={nav} appearance={appearance}
    code={'import { ' + name + ' } from "@openbitfun/nsh-ui";'}
    render={() => <WorkspaceControlSample name={name} t={nav.t} />} />;
  if (meta.category === "mobile") return <MobileReference meta={meta} nav={nav} appearance={appearance} />;
  if (meta.category === "flow-chat") return <FlowReference meta={meta} nav={nav} appearance={appearance} locale={locale} />;
  if (meta.name === "Icon") return <IconReference meta={meta} nav={nav} appearance={appearance} />;
  if (meta.category === "brand" || isMotionReference(meta.name)) return <ReferenceWorkbench meta={meta} nav={nav} appearance={appearance}
    render={state => meta.category === "brand" ? <BrandReferenceSample name={meta.name} state={state} /> : <MotionSample name={meta.name} state={state} t={nav.t} />}
    code={'import { ' + meta.name + ' } from "@openbitfun/nsh-ui";\n\n<' + meta.name + ' {...props} />'} />;
  if (isCoreReference(meta.name)) return <CoreReference meta={meta} nav={nav} appearance={appearance} />;
  return <ComplexReference meta={meta} nav={nav} appearance={appearance} />;
}

export function CatalogTokenSample(props: Props) {
  const { meta, nav, locale } = props;
  if (hasPublicSpecimen(meta.name)) return <PublicSpecimen name={meta.name} t={nav.t} />;
  if (hasWorkspaceControlSample(meta.name)) return <WorkspaceControlSample name={meta.name} t={nav.t} />;
  const state = getInitialPreviewState(meta);
  if (meta.category === "mobile") return <MobilePreview name={meta.name} state={state} nav={nav} />;
  if (meta.category === "flow-chat") return <FlowPreview name={meta.name} state={state} t={nav.t} locale={locale} interactive />;
  if (meta.category === "brand") return <BrandReferenceSample name={meta.name} state={state} />;
  if (meta.name === "Icon") return <CatalogIcon name="search" size={24} />;
  if (isMotionReference(meta.name)) return <MotionSample name={meta.name} state={state} t={nav.t} />;
  if (isCoreReference(meta.name)) return <CorePreview t={nav.t} state={state} name={meta.name} />;
  return <ComplexPreview t={nav.t} state={state} name={meta.name} />;
}
