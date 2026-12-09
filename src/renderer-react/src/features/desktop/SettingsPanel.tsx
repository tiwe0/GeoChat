import { InfoIcon, LibraryBigIcon, SettingsIcon, SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Box, Stack, Tab, Tabs } from "@mui/material";
import { useTranslation } from "react-i18next";
import { ModelSettings } from "./settings/ModelSettings";
import { GeneralSettings } from "./settings/GeneralSettings";
import { AboutSettings } from "./settings/AboutSettings";
import { ProblemBankSettings } from "./settings/ProblemBankSettings";
import type { ThinkingEffort } from "../../components/ModelMenu";
import type { McpController } from "./useMcpState";

/**
 * Desktop settings — consolidated into the 4 user-facing modules from DESIGN.md:
 * Model (credentials, interactive thinking controls, collapsible skills/style),
 * Problem Bank (sources, sync, offline downloads), General (app behavior & cache),
 * and About (version, credits, modest sponsorship, license).
 *
 * Only the active tab is mounted so opening Settings never triggers background
 * IPC/HTTP requests for inactive modules.
 */
const TABS = ["model", "problemBank", "general", "about"] as const;
export type SettingsTab = (typeof TABS)[number];

type SettingsPanelProps = {
  mcp: McpController;
  onRestartTour: () => void;
  thinkingEnabled: boolean;
  thinkingSupported: boolean;
  thinkingEffort: ThinkingEffort;
  modelLabel: string;
  onThinkingEnabledChange?: (enabled: boolean) => void;
  onThinkingEffortChange?: (effort: ThinkingEffort) => void;
  requestedTab?: { tab: SettingsTab; version: number } | null;
};

export function SettingsPanel(props: SettingsPanelProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<SettingsTab>(props.requestedTab?.tab ?? "model");
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [verticalNavigation, setVerticalNavigation] = useState(true);
  const tabIcons = {
    model: <SlidersHorizontalIcon size={18} />,
    problemBank: <LibraryBigIcon size={18} />,
    general: <SettingsIcon size={18} />,
    about: <InfoIcon size={18} />,
  } as const;

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const updateNavigation = (width: number) => setVerticalNavigation(width >= 560);
    updateNavigation(root.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) updateNavigation(entry.contentRect.width);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (props.requestedTab) setTab(props.requestedTab.tab);
  }, [props.requestedTab?.tab, props.requestedTab?.version]);

  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  return (
    <Stack ref={rootRef} className="geochat-settings" sx={{ flex: 1, minHeight: 0 }}>
      <Box className={`settings-layout${verticalNavigation ? "" : " settings-layout--compact"}`}>
        <Tabs
          className="settings-navigation"
          value={tab}
          onChange={(_event, next: SettingsTab) => setTab(next)}
          orientation={verticalNavigation ? "vertical" : "horizontal"}
          variant={verticalNavigation ? "standard" : "scrollable"}
          scrollButtons={verticalNavigation ? false : "auto"}
          allowScrollButtonsMobile
          aria-label={t("settings.navigationLabel")}
        >
          {TABS.map((value) => (
            <Tab
              key={value}
              id={`settings-tab-${value}`}
              aria-controls={`settings-panel-${value}`}
              value={value}
              icon={tabIcons[value]}
              iconPosition="start"
              label={t(`settings.tabs.${value}`)}
              title={t(`settings.tabDescriptions.${value}`)}
            />
          ))}
        </Tabs>

        <Box ref={contentRef} className={`settings-content${tab === "model" ? " settings-content--model" : ""}`}>
          {tab === "model" ? (
            <Box
              id="settings-panel-model"
              className="settings-tab-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-model"
            >
              <ModelSettings
                thinkingEnabled={props.thinkingEnabled}
                thinkingSupported={props.thinkingSupported}
                thinkingEffort={props.thinkingEffort}
                modelLabel={props.modelLabel}
                onThinkingEnabledChange={props.onThinkingEnabledChange}
                onThinkingEffortChange={props.onThinkingEffortChange}
              />
            </Box>
          ) : tab === "problemBank" ? (
            <Box
              id="settings-panel-problemBank"
              className="settings-tab-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-problemBank"
            >
              <ProblemBankSettings />
            </Box>
          ) : tab === "general" ? (
            <Box
              id="settings-panel-general"
              className="settings-tab-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-general"
            >
              <GeneralSettings mcp={props.mcp} onRestartTour={props.onRestartTour} />
            </Box>
          ) : (
            <Box
              id="settings-panel-about"
              className="settings-tab-panel"
              role="tabpanel"
              aria-labelledby="settings-tab-about"
            >
              <AboutSettings />
            </Box>
          )}
        </Box>
      </Box>
    </Stack>
  );
}
