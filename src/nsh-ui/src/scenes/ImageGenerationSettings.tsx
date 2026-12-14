import { Image, Text, View, cleanup, signal, type Signal } from "nsh";
import {
  getConfig, getModelApiSettings, getImageGenerationProviders, setImageGenerationConfig, testImageGenerationService,
  type ImageProviderPreset, type ImageServiceConfig, type MediaConfig,
} from "../api";
import { backendConnection } from "../bridge";
import { isCommandUnavailable } from "../hostCommands";
import { localizeHostError, tr } from "../i18n";
import { parseHeaderLines } from "../modelSettingsStore";
import { errorMessageOf } from "../shared/errorUtils";
import { deviceContext } from "../state";
import { space, textStyle } from "../theme";
import { ModalDialog, SelectDropdown } from "../ui/overlays";
import { Button, ConfigRow, ConfigSection, InlineConfirmBar, TextField } from "../ui/primitives";

type Dialect = ImageServiceConfig["dialect"];
type Params = NonNullable<ImageServiceConfig["params"]>;

const PROTOCOLS = [
  { value: "openai_images", label: "OpenAI Images", baseUrl: "https://api.openai.com/v1", model: "gpt-image-1" },
  { value: "dashscope_native", label: "DashScope", baseUrl: "https://dashscope.aliyuncs.com/api/v1", model: "qwen-image-plus" },
] as const;

function serviceLabel(service: ImageServiceConfig): string {
  return service.name || service.model_name || service.provider?.id || PROTOCOLS.find(protocol => protocol.value === service.dialect)?.label || service.id;
}

async function readMedia(target: string, settings = false): Promise<MediaConfig> {
  const route = { target: target || undefined };
  const value = (settings ? await getModelApiSettings("media", route) : await getConfig("media", false, route)) as MediaConfig | null;
  if (!value || !Array.isArray(value.image_services)) {
    throw new Error(tr("settings.imageGeneration.configUnavailable"));
  }
  return value;
}

export function ImageGenerationSettings(props: { device: string }) {
  const target = props.device;
  const route = { target: target || undefined };
  const media = signal<MediaConfig | null>(null);
  const loading = signal(true);
  const saving = signal(false);
  const editor = signal<{ draft: ImageServiceConfig; original?: ImageServiceConfig } | null>(null);
  const notice = signal("");
  let mounted = true;
  cleanup(() => { mounted = false; });

  const isCurrent = (connection: ReturnType<typeof backendConnection>) =>
    mounted && target === deviceContext() && connection === backendConnection();

  async function load() {
    const connection = backendConnection();
    loading.set(true);
    notice.set("");
    try {
      const value = await readMedia(target, true);
      if (isCurrent(connection)) media.set(value);
    } catch (error) {
      if (isCurrent(connection)) notice.set(errorMessageOf(error, tr("settings.imageGeneration.configUnavailable")));
    } finally {
      if (mounted && target === deviceContext()) loading.set(false);
    }
  }

  async function persist(edit: (current: MediaConfig) => MediaConfig): Promise<MediaConfig | undefined> {
    if (saving()) return;
    const connection = backendConnection();
    saving.set(true);
    try {
      const current = await readMedia(target);
      if (!isCurrent(connection)) return;
      const next = edit(current);
      try {
        await setImageGenerationConfig(next, current, route);
      } catch (error) {
        if (!errorMessageOf(error).includes("IMAGE_SERVICE_CONFIG_CONFLICT")) throw error;
        if (isCurrent(connection)) await load();
        throw new Error(tr("settings.imageGeneration.configChanged"));
      }
      if (!isCurrent(connection)) return;
      const stored = await readMedia(target, true);
      if (!isCurrent(connection)) return;
      media.set(stored);
      notice.set("");
      return stored;
    } finally {
      if (mounted && target === deviceContext()) saving.set(false);
    }
  }

  function openEditor(service?: ImageServiceConfig) {
    editor.set({
      original: service,
      draft: service ?? {
        id: globalThis.crypto?.randomUUID?.() ?? `image-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: "",
        enabled: true,
        dialect: "openai_images",
        base_url: PROTOCOLS[0].baseUrl,
        model_name: PROTOCOLS[0].model,
        api_key: "",
        auth: { type: "api_key" },
      },
    });
  }

  async function saveService(service: ImageServiceConfig, original?: ImageServiceConfig) {
    const connection = backendConnection();
    const stored = await persist(current => {
      const existing = current.image_services.find(item => item.id === service.id);
      if (JSON.stringify(existing) !== JSON.stringify(original)) {
        throw new Error(tr("settings.imageGeneration.configChanged"));
      }
      return {
        ...current,
        image_services: existing
          ? current.image_services.map(item => item.id === service.id ? service : item)
          : [...current.image_services, service],
        default_image_service: !service.enabled && current.default_image_service === service.id
          ? null : current.default_image_service,
      };
    });
    if (!stored || !isCurrent(connection)) return;
    const saved = stored.image_services.find(item => item.id === service.id);
    if (!saved) throw new Error(tr("settings.imageGeneration.configChanged"));
    if (saved.provider?.id !== service.provider?.id) {
      throw new Error(tr("settings.imageGeneration.providerUnavailable"));
    }
    const params = saved.params;
    if (params?.num_inference_steps !== service.params?.num_inference_steps
      || params?.guidance_scale !== service.params?.guidance_scale) {
      throw new Error(tr("settings.imageGeneration.parametersUnsupported"));
    }
    editor.set(null);
  }

  function chooseDefault(id: string) {
    void persist(current => {
      if (id && !current.image_services.some(service => service.id === id && service.enabled)) {
        throw new Error(tr("settings.imageGeneration.configChanged"));
      }
      return { ...current, default_image_service: id || null };
    }).catch(error => {
      if (mounted && target === deviceContext()) notice.set(errorMessageOf(error));
    });
  }

  const hasServices = () => Boolean(media()?.image_services.length);
  const canChoose = () => Boolean(media()?.default_image_service || media()?.image_services.some(service => service.enabled));
  void load();

  return (
    <ConfigSection
      title={tr("settings.imageGeneration.title")}
      fieldSurface="ambient"
      extra={<Button label={tr("settings.imageGeneration.add")} leadingIcon="plus" variant="primary" size="sm"
        testID="image-service-add" disabled={loading() || !media() || saving()} onPress={() => openEditor()} />}
      flush
    >
      <If when={Boolean(notice())}>
        <ConfigRow label={localizeHostError(notice())} labelTone="danger" divider={false}>
          <Button label={tr("common.retry")} size="sm" onPress={() => void load()} disabled={loading() || saving()} />
        </ConfigRow>
      </If>
      <If when={loading()}>
        <ConfigRow label={tr("common.loading")} divider={false} />
      </If>
      <If when={Boolean(media()) && !loading()}>
        <If when={hasServices()}>
          <ConfigRow label={tr("settings.imageGeneration.default")} controlAlign="stretch"
            description={canChoose() ? undefined : tr("settings.imageGeneration.noneEnabled")}>
            <SelectDropdown
              testID="image-service-default"
              accessibilityLabel={tr("settings.imageGeneration.default")}
              fullWidth
              size="sm"
              value={media()?.default_image_service ?? ""}
              disabled={saving() || !canChoose()}
              options={[
                { value: "", label: tr("settings.imageGeneration.noDefault") },
                ...(media()?.image_services ?? []).map(service => ({
                  value: service.id, label: serviceLabel(service), disabled: !service.enabled,
                  accessibilityLabel: `image-service-default-${service.id}`,
                })),
              ]}
              onChange={chooseDefault}
            />
          </ConfigRow>
        </If>
        <If when={!hasServices()}>
          <ConfigRow label={tr("settings.imageGeneration.empty")} divider={false} />
        </If>
        <Each of={media()?.image_services ?? []} key={service => service.id}>
          {(service, index) => (
            <ConfigRow
              divider={index() + 1 < (media()?.image_services.length ?? 0)}
              label={serviceLabel(service())}
              description={service().enabled
                ? service().model_name || PROTOCOLS.find(protocol => protocol.value === service().dialect)?.label
                : tr("common.disabled")}
            >
              <Button label={tr("common.edit")} size="sm" disabled={saving()}
                testID={`image-service-edit-${service().id}`} onPress={() => openEditor(service())} />
            </ConfigRow>
          )}
        </Each>
      </If>
      <Each of={editor() ? [editor()!] : []} key={entry => entry.draft.id}>
        {entry => (
          <ImageServiceEditor
            initial={entry().draft}
            editing={Boolean(entry().original)}
            route={route}
            onClose={() => editor.set(null)}
            onSave={service => saveService(service, entry().original)}
          />
        )}
      </Each>
    </ConfigSection>
  );
}

function ImageServiceEditor(props: {
  initial: ImageServiceConfig;
  editing: boolean;
  route: { target?: string };
  onClose: () => void;
  onSave: (service: ImageServiceConfig) => Promise<void>;
}) {
  const draft = signal(props.initial);
  const headers = signal(Object.entries(props.initial.custom_headers ?? {})
    .map(([name, value]) => `${name}: ${value}`).join("\n"));
  const advanced = signal(false);
  const count = signal(props.initial.params?.n?.toString() ?? "");
  const seed = signal(props.initial.params?.seed?.toString() ?? "");
  const steps = signal(props.initial.params?.num_inference_steps?.toString() ?? "");
  const scale = signal(props.initial.params?.guidance_scale?.toString() ?? "");
  const providers = signal<ImageProviderPreset[]>([]);
  const status = signal("");
  const preview = signal("");
  const confirmTest = signal(false);
  const busy = signal<"test" | "save" | null>(null);
  let mounted = true;
  cleanup(() => { mounted = false; });

  const binding = () => draft().provider;
  const provider = () => providers().find(entry => entry.id === binding()?.id);
  const choice = () => binding()?.id ?? draft().dialect;
  const choices = () => [
    ...PROTOCOLS,
    ...providers().map(entry => ({
      value: entry.id,
      label: entry.label,
      disabled: !entry.available,
      description: entry.available ? undefined : tr("settings.imageGeneration.publicApiUnavailable"),
      accessibilityLabel: `image-provider-${entry.id}`,
    })),
    ...(binding() && !provider() ? [{ value: choice(), label: choice(), disabled: true }] : []),
  ];
  const clearTestResult = () => {
    status.set("");
    preview.set("");
    confirmTest.set(false);
  };
  const patch = (update: Partial<ImageServiceConfig>) => {
    clearTestResult();
    draft.update(value => ({ ...value, ...update }));
  };
  const editText = (field: Signal<string>, value: string) => {
    clearTestResult();
    field.set(value);
  };
  const patchParams = (update: Partial<Params>) => patch({ params: { ...draft().params, ...update } });
  const supports = (field: keyof Params) => Boolean(provider()?.fields.includes(field));

  void getImageGenerationProviders(props.route).then(entries => {
    if (mounted && Array.isArray(entries)) providers.set(entries);
  }, error => {
    if (mounted && !isCommandUnavailable(error, "get_image_generation_providers")) {
      status.set(errorMessageOf(error));
    }
  });

  function changeProtocol(value: string) {
    if (value === choice() && (!draft().auth || draft().auth?.type === "api_key")) return;
    const preset = providers().find(entry => entry.id === value && entry.available);
    const legacy = PROTOCOLS.find(entry => entry.value === value);
    if (!preset && !legacy) return;
    const dialect: Dialect = legacy?.value ?? "openai_images";
    advanced.set(false);
    headers.set("");
    count.set("");
    seed.set("");
    steps.set("");
    scale.set("");
    patch({
      provider: preset ? { id: preset.id } : undefined,
      params: undefined,
      dialect,
      auth: { type: "api_key" },
      base_url: legacy?.baseUrl ?? "",
      request_url: undefined,
      model_name: preset?.model_example ?? legacy?.model ?? "",
      api_key: "",
      custom_headers: undefined,
      custom_headers_mode: undefined,
      skip_ssl_verify: false,
    });
  }

  function configForAction(): ImageServiceConfig {
    const value = draft();
    const model = value.model_name.trim();
    const base = value.base_url.trim();
    const request = value.request_url?.trim() || undefined;
    const parsedHeaders = value.provider ? parseHeaderLines(headers()) : value.custom_headers;
    const preset = provider();
    if (value.provider) {
      if (!preset?.available) throw new Error(tr("settings.imageGeneration.providerUnavailable"));
      if ((preset.model_required && !model) || (preset.endpoint_required && !value.provider.endpoint?.trim())
        || (preset.client_id_required && !value.provider.client_id?.trim()) || !value.api_key.trim()) {
        throw new Error(tr("settings.imageGeneration.providerRequired"));
      }
    } else if (!model || (!base && !request) || !value.api_key.trim()) {
      throw new Error(tr("settings.imageGeneration.required"));
    }
    if (typeof parsedHeaders === "string") {
      throw new Error(tr("settings.imageGeneration.invalidHeaders"));
    }
    const optionalNumber = (text: string, integer: boolean, positive: boolean) => {
      if (!text.trim()) return undefined;
      const number = Number(text);
      if (!Number.isFinite(number) || (integer && !Number.isSafeInteger(number)) || (positive && number <= 0)) {
        throw new Error(tr("settings.imageGeneration.invalidNumber"));
      }
      return number;
    };
    return {
      ...value,
      name: value.name.trim() || preset?.label || model,
      base_url: value.provider ? "" : base,
      request_url: value.provider ? undefined : request,
      model_name: model,
      api_key: value.api_key.trim(),
      provider: value.provider ? {
        id: value.provider.id,
        endpoint: value.provider.endpoint?.trim() || undefined,
        client_id: value.provider.client_id?.trim() || undefined,
      } : undefined,
      custom_headers: parsedHeaders,
      params: value.provider ? {
        ...value.params,
        ...(supports("n") ? { n: optionalNumber(count(), true, true) } : {}),
        ...(supports("seed") ? { seed: optionalNumber(seed(), true, false) } : {}),
        ...(supports("num_inference_steps") ? { num_inference_steps: optionalNumber(steps(), true, true) } : {}),
        ...(supports("guidance_scale") ? { guidance_scale: optionalNumber(scale(), false, false) } : {}),
      } : value.params,
    };
  }

  async function perform(action: "test" | "save") {
    if (busy()) return;
    const connection = backendConnection();
    clearTestResult();
    busy.set(action);
    try {
      const service = configForAction();
      if (action === "save") {
        await props.onSave(service);
      } else {
        const result = await testImageGenerationService(service, props.route);
        if (mounted && connection === backendConnection()) {
          if (result.success && result.mime?.startsWith("image/") && result.image_base64) {
            preview.set(`data:${result.mime};base64,${result.image_base64}`);
            status.set(tr("settings.imageGeneration.testPassed"));
          } else {
            status.set(result.success
              ? tr("settings.imageGeneration.testEmpty")
              : result.error_kind === "rate_limited" ? tr("error.rateLimited")
              : result.error_kind === "content_filtered" ? tr("review.recovery.contentPolicy")
              : result.error_kind === "timeout" ? tr("error.timedOut")
              : result.error_kind === "empty_result" ? tr("settings.imageGeneration.testEmpty")
              : result.error_kind === "permission" ? tr("review.recovery.permission")
              : result.error_kind === "auth" ? tr("settings.models.providerAuthFailed")
              : localizeHostError(result.message, "model") || tr("settings.imageGeneration.testFailed"));
          }
        }
      }
    } catch (error) {
      if (mounted && connection === backendConnection()) {
        status.set(action === "test" && isCommandUnavailable(error, "test_image_generation_service")
          ? tr("settings.imageGeneration.testUnsupported")
          : localizeHostError(error, action === "test" ? "model" : "service") || tr(action === "test" ? "settings.imageGeneration.testFailed" : "settings.imageGeneration.saveFailed"));
      }
    } finally {
      if (mounted) busy.set(null);
    }
  }

  const close = () => { if (!busy()) props.onClose(); };
  function requestTest() {
    try {
      configForAction();
      confirmTest.set(true);
    } catch (error) {
      clearTestResult();
      status.set(errorMessageOf(error, tr("settings.imageGeneration.testFailed")));
    }
  }

  return (
    <ModalDialog open title={tr(props.editing ? "settings.imageGeneration.edit" : "settings.imageGeneration.add")}
      accessibilityLabel="image-service-editor" size="md" onClose={close} closeOnBackdropPress={false}
      footer={
        <If when={confirmTest()} else={
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, justifyContent: "flex-end" }}>
            <Button label={tr("common.cancel")} disabled={Boolean(busy())} onPress={close} />
            <Button label={tr(busy() === "test" ? "common.testing" : "settings.imageGeneration.test")}
              testID="image-service-test" disabled={Boolean(busy())} onPress={requestTest} />
            <Button label={tr("common.save")} variant="primary" testID="image-service-save"
              disabled={Boolean(busy())} onPress={() => void perform("save")} />
          </View>
        }>
          <InlineConfirmBar message={tr("settings.imageGeneration.testNote")}
            onConfirm={() => void perform("test")} onCancel={() => confirmTest.set(false)} />
        </If>
      }
    >
      <View style={{ gap: space.md }}>
        <View style={{ gap: space.xs }}>
          <Text style={textStyle("label")}>{tr("settings.models.providerFormat")}</Text>
          <SelectDropdown options={choices()} value={choice()} disabled={Boolean(busy())} searchable={choices().length > 8}
            testID="image-service-provider"
            accessibilityLabel={tr("settings.models.providerFormat")} onChange={changeProtocol} fullWidth />
        </View>
        <If when={!binding()}>
          <TextField label={tr("settings.models.baseUrl")} value={draft().request_url ?? draft().base_url}
            disabled={Boolean(busy())} testID="image-service-base-url"
            onChange={url => patch(draft().request_url == null ? { base_url: url } : { request_url: url })} />
        </If>
        <If when={Boolean(provider()?.endpoint_required)}>
          <TextField label={tr("settings.imageGeneration.providerEndpoint")} value={binding()?.endpoint ?? ""}
            disabled={Boolean(busy())} onChange={endpoint => patch({ provider: { ...binding()!, endpoint } })} />
        </If>
        <If when={!binding() || Boolean(provider()?.model_required)}>
          <TextField label={tr("settings.models.modelName")} value={draft().model_name} disabled={Boolean(busy())}
            testID="image-service-model" onChange={model_name => patch({ model_name })} />
        </If>
        <If when={Boolean(provider()?.client_id_required)}>
          <TextField label={tr("settings.imageGeneration.clientId")} value={binding()?.client_id ?? ""}
            disabled={Boolean(busy())} onChange={client_id => patch({ provider: { ...binding()!, client_id } })} />
        </If>
        <TextField label={tr(provider()?.client_id_required ? "settings.imageGeneration.clientSecret"
          : provider()?.access_token_required ? "settings.imageGeneration.accessToken" : "settings.models.apiKey")}
          value={draft().api_key} masked disabled={Boolean(busy())} testID="image-service-api-key"
          onChange={api_key => patch({ api_key })} />
        <If when={Boolean(provider()?.available)}>
          <Button label={tr("settings.models.advanced")} size="sm" testID="image-service-advanced"
            disabled={Boolean(busy())} onPress={() => advanced.set(!advanced())} />
        </If>
        <If when={advanced() && Boolean(provider()?.available)}>
          <If when={supports("size")}>
            <TextField label={tr("settings.imageGeneration.size")} value={draft().params?.size ?? ""}
              placeholder="1024x1024" disabled={Boolean(busy())}
              testID="image-service-size" onChange={size => patchParams({ size: size || undefined })} />
          </If>
          <If when={supports("aspect_ratio")}>
            <TextField label={tr("settings.imageGeneration.aspectRatio")} value={draft().params?.aspect_ratio ?? ""}
              placeholder="1:1" disabled={Boolean(busy())}
              onChange={aspect_ratio => patchParams({ aspect_ratio: aspect_ratio.trim() || undefined })} />
          </If>
          <If when={supports("resolution")}>
            <TextField label={tr("settings.imageGeneration.resolution")} value={draft().params?.resolution ?? ""}
              disabled={Boolean(busy())}
              onChange={resolution => patchParams({ resolution: resolution.trim() || undefined })} />
          </If>
          <If when={!provider()?.endpoint_required && !provider()?.client_id_required}>
            <TextField label={tr("settings.imageGeneration.endpoint")} value={binding()?.endpoint ?? ""}
              disabled={Boolean(busy())} onChange={endpoint => patch({ provider: { ...binding()!, endpoint } })} />
          </If>
          <If when={supports("n")}>
            <TextField label={tr("settings.imageGeneration.count")} value={count()}
              content="number" disabled={Boolean(busy())} onChange={value => editText(count, value)} />
          </If>
          <TextField label={tr("settings.models.customHeaders")} hint={tr("settings.models.customHeadersHint")}
            value={headers()} multiline monospace disabled={Boolean(busy())} onChange={value => editText(headers, value)} />
          <If when={supports("quality")}>
            <TextField label={tr("settings.imageGeneration.quality")} value={draft().params?.quality ?? ""}
              disabled={Boolean(busy())} onChange={quality => patchParams({ quality: quality || undefined })} />
          </If>
          <If when={supports("background")}>
            <TextField label={tr("settings.imageGeneration.background")} value={draft().params?.background ?? ""}
              disabled={Boolean(busy())} onChange={background => patchParams({ background: background || undefined })} />
          </If>
          <If when={supports("output_format")}>
            <TextField label={tr("settings.imageGeneration.outputFormat")} value={draft().params?.output_format ?? ""}
              disabled={Boolean(busy())} onChange={output_format => patchParams({ output_format: output_format || undefined })} />
          </If>
          <If when={supports("negative_prompt")}>
            <TextField label={tr("settings.imageGeneration.negativePrompt")} value={draft().params?.negative_prompt ?? ""}
              disabled={Boolean(busy())} onChange={negative_prompt => patchParams({ negative_prompt: negative_prompt || undefined })} />
          </If>
          <If when={supports("seed")}>
            <TextField label={tr("settings.imageGeneration.seed")} value={seed()}
              content="number" disabled={Boolean(busy())} onChange={value => editText(seed, value)} />
          </If>
          <If when={supports("num_inference_steps")}>
            <TextField label={tr("settings.imageGeneration.providerSteps")}
              value={steps()} content="number" disabled={Boolean(busy())} testID="image-service-steps"
              onChange={value => editText(steps, value)} />
          </If>
          <If when={supports("guidance_scale")}>
            <TextField label={tr("settings.imageGeneration.providerGuidance")}
              value={scale()} disabled={Boolean(busy())} testID="image-service-guidance"
              onChange={value => editText(scale, value)} />
          </If>
        </If>
        <If when={Boolean(status())}>
          <Text style={textStyle("caption")} testID="image-service-status">{status()}</Text>
        </If>
        <If when={preview()}>
          {image => <Image src={image()} testID="image-service-test-preview"
            accessibilityLabel={tr("settings.imageGeneration.testPreview")}
            style={{ width: "100%", height: 220, objectFit: "contain" }}
            onError={() => {
              if (!preview() || preview() !== image()) return;
              preview.set("");
              status.set(tr("settings.imageGeneration.testPreviewFailed"));
            }} />}
        </If>
      </View>
    </ModalDialog>
  );
}
