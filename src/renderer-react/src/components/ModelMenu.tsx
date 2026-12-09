import {
  ArrowLeftIcon,
  BrainCircuitIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  SettingsIcon,
} from "lucide-react";
import {
  Box,
  Button,
  ButtonBase,
  Divider,
  ListItemIcon,
  ListItemText,
  MenuItem,
  MenuList,
  Paper,
  Popper,
  Slider,
  Switch,
  Typography,
} from "@mui/material";
import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FLOATING_SURFACE_ELEVATION } from "../theme";
import { AGENT_PROVIDER_REGISTRY, CUSTOM_AGENT_PROVIDER_ID } from "@geochat-ai/app/model-registry";
import { DESKTOP_CONFIG_CHANGED_EVENT, readDesktopConfig } from "../../../shared/desktop/desktop-config";
import type { RuntimeModelOption } from "../features/models/modelCatalog";

const MotionPaper = motion.create(Paper);

const providerLabels = new Map<string, string>(
  AGENT_PROVIDER_REGISTRY.map((provider) => [provider.id, provider.label]),
);
const compactProviderLabels: Record<string, string> = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  anthropic: "Claude",
  google: "Gemini",
  openrouter: "OpenRouter",
  qwen: "Qwen",
};

function providerLabel(provider: string, options?: readonly RuntimeModelOption[]) {
  return (
    options?.find((option) => option.providerLabel)?.providerLabel ??
    compactProviderLabels[provider] ??
    providerLabels.get(provider) ??
    provider.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase())
  );
}

function modelIdLabel(option: RuntimeModelOption) {
  if (option.callName) return option.callName;
  // Provider grouping makes the prefix redundant, leaving more room for the
  // model identifier while preserving the complete id in the item tooltip.
  const prefix = `${option.provider}/`;
  return option.id.startsWith(prefix) ? option.id.slice(prefix.length) : option.id;
}

export function readConfiguredProviders(): ReadonlySet<string> {
  const config = readDesktopConfig();
  const configured = new Set<string>();
  for (const [provider, entry] of Object.entries(config.providerCredentials)) {
    if (entry.credentialRef.trim()) configured.add(provider);
  }
  if (config.customProvider.credentialRef.trim()) {
    configured.add(CUSTOM_AGENT_PROVIDER_ID);
  }
  return configured;
}

export type ThinkingEffort = "light" | "standard" | "extended";

type ModelMenuProps = {
  value: string;
  models: readonly RuntimeModelOption[];
  disabled: boolean;
  thinkingEnabled: boolean;
  thinkingSupported: boolean;
  thinkingEffort: ThinkingEffort;
  portalContainer: () => Element | null;
  onChange: (value: string) => void;
  onThinkingEnabledChange: (value: boolean) => void;
  onThinkingEffortChange: (value: ThinkingEffort) => void;
  configuredProviders?: ReadonlySet<string>;
  onOpenModelSettings?: () => void;
  onConfigureProvider?: (provider: string) => void;
  tourId?: string;
  compact?: boolean;
};

export function ModelMenu({
  value,
  models,
  disabled,
  thinkingEnabled,
  thinkingSupported,
  thinkingEffort,
  portalContainer,
  onChange,
  onThinkingEnabledChange,
  onThinkingEffortChange,
  configuredProviders: configuredProvidersProp,
  onOpenModelSettings,
  onConfigureProvider,
  tourId,
  compact = false,
}: ModelMenuProps) {
  const { t } = useTranslation();
  const [anchorElement, setAnchorElement] = useState<HTMLButtonElement | null>(null);
  const [menuMounted, setMenuMounted] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [providerView, setProviderView] = useState<string | null>(null);
  const [storedConfiguredProviders, setStoredConfiguredProviders] = useState<ReadonlySet<string>>(() =>
    readConfiguredProviders(),
  );
  const menuRef = useRef<HTMLUListElement>(null);
  const configuredProviders = configuredProvidersProp ?? storedConfiguredProviders;

  useEffect(() => {
    if (configuredProvidersProp) return;
    const sync = () => setStoredConfiguredProviders(readConfiguredProviders());
    globalThis.addEventListener?.(DESKTOP_CONFIG_CHANGED_EVENT, sync);
    return () => globalThis.removeEventListener?.(DESKTOP_CONFIG_CHANGED_EVENT, sync);
  }, [configuredProvidersProp]);
  const selectedModel = models.find((option) => option.id === value);
  const modelGroups = models.reduce<Array<{ provider: string; options: RuntimeModelOption[] }>>((groups, option) => {
    const group = groups.find((entry) => entry.provider === option.provider);
    if (group) group.options.push(option);
    else groups.push({ provider: option.provider, options: [option] });
    return groups;
  }, []);
  const open = menuOpen && Boolean(anchorElement);
  const modeLabel = !thinkingSupported
    ? t("model.thinkingUnavailable")
    : thinkingEnabled
      ? t("model.thinkingEnabled")
      : t("model.thinkingDisabled");

  useEffect(() => {
    if (menuOpen || !menuMounted) return;
    const timer = window.setTimeout(() => {
      setMenuMounted(false);
      setAnchorElement(null);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [menuMounted, menuOpen]);

  useEffect(() => {
    if (!anchorElement) return;
    const ownerDocument = anchorElement.ownerDocument;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      const eventPath = event.composedPath();
      if (eventPath.includes(anchorElement) || (menuRef.current && eventPath.includes(menuRef.current))) return;
      setMenuOpen(false);
    };
    const closeOnOutsideFocus = (event: FocusEvent) => {
      const eventPath = event.composedPath();
      if (eventPath.includes(anchorElement) || (menuRef.current && eventPath.includes(menuRef.current))) return;
      setMenuOpen(false);
    };
    const closeOnWindowBlur = () => setMenuOpen(false);

    ownerDocument.addEventListener("pointerdown", closeOnOutsidePointerDown, true);
    ownerDocument.addEventListener("focusin", closeOnOutsideFocus, true);
    ownerDocument.defaultView?.addEventListener("blur", closeOnWindowBlur);
    return () => {
      ownerDocument.removeEventListener("pointerdown", closeOnOutsidePointerDown, true);
      ownerDocument.removeEventListener("focusin", closeOnOutsideFocus, true);
      ownerDocument.defaultView?.removeEventListener("blur", closeOnWindowBlur);
    };
  }, [anchorElement]);

  function selectModel(modelId: string) {
    onChange(modelId);
    setMenuOpen(false);
  }

  function toggleMenu(button: HTMLButtonElement) {
    if (menuMounted) {
      setMenuOpen(false);
      return;
    }
    setAnchorElement(button);
    setProviderView(null);
    setMenuMounted(true);
    window.requestAnimationFrame(() => setMenuOpen(true));
  }

  return (
    <>
      <ButtonBase
        id="geogebra-copilot-model-button"
        type="button"
        disabled={disabled}
        aria-label={t("model.selectCurrent", { model: selectedModel?.label ?? value })}
        aria-controls={open ? "geogebra-copilot-model-menu" : undefined}
        aria-haspopup="menu"
        aria-expanded={open ? "true" : undefined}
        title={t("model.selectTitle", { model: selectedModel?.label ?? value })}
        data-copilot-tour={tourId}
        data-copilot-thinking-tour="thinking"
        onClick={(event) => toggleMenu(event.currentTarget)}
        sx={{
          minWidth: 0,
          maxWidth: 180,
          px: 0.75,
          py: 0.5,
          gap: 0.35,
          borderRadius: 1,
          color: "text.secondary",
          bgcolor: open ? "action.selected" : "transparent",
          "&:hover": { bgcolor: "action.hover" },
          "&:focus-visible": { outline: "2px solid", outlineColor: "primary.main", outlineOffset: 1 },
        }}
      >
        <BrainCircuitIcon size={18} />
        <Typography variant="caption" noWrap sx={{ maxWidth: 118, fontWeight: 600 }}>
          {selectedModel?.label ?? value} · {modeLabel}
        </Typography>
        <ChevronDownIcon
          size={17}
          style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform 160ms ease" }}
        />
      </ButtonBase>
      <Popper
        id="geogebra-copilot-model-menu"
        anchorEl={compact ? (anchorElement?.closest("form") ?? anchorElement) : anchorElement}
        open={menuMounted}
        container={portalContainer}
        placement={compact ? "top-start" : "top-end"}
        modifiers={[
          { name: "offset", options: { offset: [0, compact ? 6 : 4] } },
          { name: "preventOverflow", options: { padding: 8 } },
        ]}
        sx={{ zIndex: (theme) => theme.zIndex.tooltip }}
      >
        <MotionPaper
          elevation={FLOATING_SURFACE_ELEVATION}
          initial={{ opacity: 0, y: 4, scale: 0.96 }}
          animate={open ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: 4, scale: 0.96 }}
          transition={{ duration: 0.16, ease: "easeOut" }}
          onContextMenu={(event) => event.preventDefault()}
          sx={{
            width: compact ? 216 : 320,
            maxWidth: "calc(100vw - 24px)",
            border: 1,
            borderColor: "divider",
            borderRadius: compact ? 2 : 1,
            overflow: "hidden",
          }}
        >
          <MenuList
            ref={menuRef}
            data-copilot-no-drag
            dense
            autoFocusItem={open}
            aria-labelledby="geogebra-copilot-model-button"
            sx={{
              maxHeight: compact ? "min(286px, 46vh)" : "min(480px, 66vh)",
              overflowY: "auto",
              px: 0.5,
              py: compact ? 0.25 : 0.5,
              scrollbarWidth: "thin",
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              setMenuOpen(false);
              anchorElement?.focus();
            }}
          >
            <ListItemText
              sx={{ px: compact ? 1 : 1.5, py: compact ? 0.125 : 0.5 }}
              primary={
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  {t("model.responseMode")}
                </Typography>
              }
            />
            <MenuItem
              disabled={!thinkingSupported}
              onClick={() => onThinkingEnabledChange(!thinkingEnabled)}
              sx={{ minHeight: compact ? 34 : 48, px: compact ? 1 : 1.25, borderRadius: 0.75 }}
            >
              <ListItemText primary={thinkingSupported ? t("model.thinkingEnabled") : t("model.thinkingUnavailable")} />
              <Switch
                edge="end"
                size="small"
                disabled={!thinkingSupported}
                checked={thinkingEnabled}
                onChange={(event) => onThinkingEnabledChange(event.target.checked)}
                onClick={(event) => event.stopPropagation()}
                slotProps={{ input: { "aria-label": t("model.thinkingEnabled") } }}
              />
            </MenuItem>
            {thinkingSupported && thinkingEnabled && (
              <>
                <Divider sx={{ my: 0.5 }} />
                <Box sx={{ px: 1.5, py: 0.75 }}>
                  <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", mb: 0.25 }}>
                    <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                      {t("model.thinkingEffort")}
                    </Typography>
                    <Typography variant="caption" color="primary.main" sx={{ fontWeight: 700 }}>
                      {t(`model.effort.${thinkingEffort}`)}
                    </Typography>
                  </Box>
                  <Slider
                    aria-label={t("model.thinkingEffort")}
                    min={0}
                    max={2}
                    step={1}
                    value={["light", "standard", "extended"].indexOf(thinkingEffort)}
                    marks={["light", "standard", "extended"].map((effort, index) => ({
                      value: index,
                      label: t(`model.effort.${effort}`),
                    }))}
                    onChange={(_, value) => {
                      if (typeof value !== "number") return;
                      const effort = (["light", "standard", "extended"] as const)[value];
                      if (effort) onThinkingEffortChange(effort);
                    }}
                    valueLabelDisplay="off"
                    sx={{
                      mt: 1.25,
                      mb: 1.5,
                      px: 0.25,
                      "& .MuiSlider-markLabel": { fontSize: "0.64rem", color: "text.disabled" },
                      "& .MuiSlider-markLabel[data-index='1']": { color: "text.secondary" },
                    }}
                  />
                </Box>
              </>
            )}
            <Divider sx={{ my: compact ? 0.25 : 0.5 }} />
            <ListItemText
              sx={{ px: compact ? 1 : 1.5, py: compact ? 0.125 : 0.5 }}
              primary={
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  {t("model.models")}
                </Typography>
              }
            />
            {providerView === null ? (
              <>
                {modelGroups.map(({ provider, options }) => {
                  const current = options.find((option) => option.id === value);
                  const configured = configuredProviders.has(provider);
                  const secondaryCopy = configured
                    ? current
                      ? current.label
                      : t("model.modelCount", { count: options.length })
                    : `${t("model.apiKeyNeeded")} · ${t("model.modelCount", { count: options.length })}`;
                  return (
                    <MenuItem
                      key={provider}
                      data-provider={provider}
                      data-provider-configured={configured ? "true" : "false"}
                      onClick={() => setProviderView(provider)}
                      sx={{ minHeight: compact ? 34 : 44, px: compact ? 1 : 1.25, borderRadius: 0.75 }}
                    >
                      <Box
                        aria-hidden="true"
                        sx={{
                          width: 8,
                          height: 8,
                          mr: 1,
                          flexShrink: 0,
                          borderRadius: "50%",
                          bgcolor: configured ? "success.main" : "transparent",
                          border: configured ? "none" : "1.5px solid",
                          borderColor: "text.disabled",
                        }}
                      />
                      <ListItemText
                        primary={providerLabel(provider, options)}
                        secondary={secondaryCopy}
                        slotProps={{
                          primary: {
                            noWrap: true,
                            sx: {
                              fontSize: "0.82rem",
                              fontWeight: 700,
                              color: configured ? "text.primary" : "text.secondary",
                            },
                          },
                          secondary: {
                            noWrap: true,
                            sx: {
                              fontSize: "0.68rem",
                              color: configured ? "text.secondary" : "text.disabled",
                            },
                          },
                        }}
                        sx={{ minWidth: 0, my: 0 }}
                      />
                      <ChevronRightIcon size={18} color="#9ca3af" />
                    </MenuItem>
                  );
                })}
              </>
            ) : (
              (() => {
                const group = modelGroups.find((entry) => entry.provider === providerView);
                if (!group) return null;
                const providerConfigured = configuredProviders.has(providerView);
                return (
                  <>
                    <MenuItem
                      onClick={() => setProviderView(null)}
                      sx={{ minHeight: compact ? 28 : 34, px: 1, color: "text.secondary" }}
                    >
                      <ArrowLeftIcon size={17} style={{ marginRight: 6 }} />
                      <Typography variant="caption" sx={{ fontWeight: 700, flex: 1 }}>
                        {providerLabel(providerView, group.options)}
                      </Typography>
                      <Box
                        aria-hidden="true"
                        sx={{
                          width: 7,
                          height: 7,
                          borderRadius: "50%",
                          bgcolor: providerConfigured ? "success.main" : "transparent",
                          border: providerConfigured ? "none" : "1.5px solid",
                          borderColor: "text.disabled",
                        }}
                      />
                    </MenuItem>
                    {!providerConfigured ? (
                      <Box
                        sx={{
                          px: 1.25,
                          py: 0.75,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 1,
                        }}
                      >
                        <Typography variant="caption" color="text.secondary">
                          {t("model.apiKeyNeeded")}
                        </Typography>
                        {onConfigureProvider || onOpenModelSettings ? (
                          <Button
                            size="small"
                            variant="text"
                            startIcon={<SettingsIcon size={13} />}
                            onClick={() => {
                              setMenuOpen(false);
                              if (onConfigureProvider) onConfigureProvider(providerView);
                              else onOpenModelSettings?.();
                            }}
                            sx={{ minWidth: 0, px: 0.75, py: 0.15, fontSize: "0.7rem", textTransform: "none" }}
                          >
                            {t("model.configureKey")}
                          </Button>
                        ) : null}
                      </Box>
                    ) : null}
                    {group.options.map((option) => {
                      const selected = option.id === value;
                      const idLabel = modelIdLabel(option);
                      return (
                        <MenuItem
                          key={option.id}
                          selected={selected}
                          onClick={() => selectModel(option.id)}
                          title={`${option.label} · ${option.id}`}
                          sx={{
                            minHeight: compact ? 34 : 40,
                            px: compact ? 1 : 1.25,
                            borderRadius: 0.75,
                            alignItems: "center",
                          }}
                        >
                          <ListItemText
                            primary={option.label}
                            secondary={idLabel}
                            slotProps={{
                              primary: { noWrap: true, sx: { fontSize: "0.82rem", fontWeight: selected ? 700 : 600 } },
                              secondary: {
                                noWrap: true,
                                sx: { fontSize: "0.66rem", lineHeight: 1.1, color: "text.disabled" },
                              },
                            }}
                            sx={{ minWidth: 0, my: 0 }}
                          />
                          <ListItemIcon sx={{ minWidth: 24, justifyContent: "flex-end" }}>
                            {selected && <CheckIcon size={18} color="#2563eb" />}
                          </ListItemIcon>
                        </MenuItem>
                      );
                    })}
                  </>
                );
              })()
            )}
          </MenuList>
        </MotionPaper>
      </Popper>
    </>
  );
}
