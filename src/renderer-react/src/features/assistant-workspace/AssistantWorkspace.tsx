import type { Step } from "react-joyride";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useReducedMotion } from "motion/react";
import { AssistantRuntimeProvider, type AssistantRuntime } from "@assistant-ui/react";
import { GeoChatToolApprovalContext } from "../assistant-ui/GeoChatMessageParts";
import { useAgentRunChat } from "../../hooks/useAgentRunChat";
import { formatAgentRunError } from "../agent-run/errorMessage";
import { useLocalSession } from "../local-session/useLocalSession";
import { SettingsPanel, type SettingsTab } from "../desktop/SettingsPanel";
import { useConversations } from "../conversations/useConversations";
import { useConversationBlackboard } from "../conversations/useConversationBlackboard";
import { usePanelWindow } from "../panel-window/usePanelWindow";
import { LanguageButton } from "../../components/LanguageButton";
import { ModelMenu, readConfiguredProviders } from "../../components/ModelMenu";
import type { ProblemHandoffPayload } from "../../components/ProblemBankSidecar";
import { backendAuthToken, backendOrigin } from "../desktop/runtime";
import { DESKTOP_CONFIG_CHANGED_EVENT } from "../../../../shared/desktop/desktop-config";
import type { GeoGebraSelectionContext, GeoGebraSelectionRefreshReason } from "../../geogebra/selection-context";
import { useFusionModeController, useInteractionMode, useInteractionModeTransition } from "../fusion-mode";
import { shouldAutoLaunchOnboardingTour, shouldShowFirstRunSetup, useOnboardingState } from "./useOnboardingState";
import { FirstRunSetupCard } from "../onboarding/FirstRunSetupCard";
import { resetChoiceScenarioBaselines } from "../geogebra/choiceScenario";
import { GeoChatComposerInsertContext } from "../geogebra/CanvasObjectChips";
import { isCanvasMutatingToolName, useConstructionTimeline } from "../geogebra/useConstructionTimeline";
import { ConstructionTimelineBar } from "../geogebra/ConstructionTimelineBar";
import { composeProblemHandoffDraft } from "../problem-bank/problemBankStore";
import { resolveConversationModelId, useAssistantModelState } from "./useAssistantModelState";
import { AssistantFusionSurface } from "./AssistantFusionSurface";
import { AssistantWindowSurface } from "./AssistantWindowSurface";
import { useProblemBankPanel } from "./useProblemBankPanel";
import { useAssistantSubmission } from "./useAssistantSubmission";
import { useAssistantSessionState } from "./useAssistantSessionState";
import { useAssistantFusionPanel } from "./useAssistantFusionPanel";
import { useAssistantRuntimeBridge } from "./useAssistantRuntimeBridge";
import { useAssistantDebugMcp } from "./useAssistantDebugMcp";
import { useAssistantLanguageTransition } from "./useAssistantLanguageTransition";
import { useGeoGebraRuntime } from "../../geogebra/runtime";

export function AssistantWorkspace({
  canvasReady = true,
  selectionContext = { status: "unavailable", objectNames: [] },
  onRefreshSelection,
}: {
  canvasReady?: boolean;
  selectionContext?: GeoGebraSelectionContext;
  onRefreshSelection?: (reason: GeoGebraSelectionRefreshReason) => GeoGebraSelectionContext | undefined;
}) {
  const { t, i18n } = useTranslation();
  const geogebraRuntime = useGeoGebraRuntime();
  const reduceMotion = useReducedMotion();
  const interaction = useInteractionMode();
  const modeTransition = useInteractionModeTransition(interaction);
  const fusionController = useFusionModeController(interaction.mode === "fusion");
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [panelView, setPanelView] = useState<"chat" | "user">("chat");
  const [settingsTabRequest, setSettingsTabRequest] = useState<{ tab: SettingsTab; version: number } | null>(null);
  const { controller: assistantSessionController, snapshot: assistantSession } = useAssistantSessionState();
  const {
    conversationId: currentConversationId,
    title: currentConversationTitle,
    threadId: assistantThreadId,
    model: selectedModel,
    thinkingEnabled,
    thinkingEffort,
  } = assistantSession;
  const [conversationDrawerOpen, setConversationDrawerOpen] = useState(false);
  const [blackboardOpen, setBlackboardOpen] = useState(false);
  const onboarding = useOnboardingState();
  const [configuredProviders, setConfiguredProviders] = useState<ReadonlySet<string>>(() => readConfiguredProviders());
  const suppressBlackboardToggleRef = useRef(false);
  const assistantRuntimeRef = useRef<AssistantRuntime | null>(null);
  const pendingFusionSelectionRef = useRef<readonly string[] | null>(null);
  const preTurnCanvasXmlRef = useRef<string | null>(null);
  const turnMutatedCanvasRef = useRef(false);

  useEffect(() => {
    const syncConfigured = () => setConfiguredProviders(readConfiguredProviders());
    globalThis.addEventListener?.(DESKTOP_CONFIG_CHANGED_EVENT, syncConfigured);
    return () => globalThis.removeEventListener?.(DESKTOP_CONFIG_CHANGED_EVENT, syncConfigured);
  }, []);

  const hasConfiguredProvider = configuredProviders.size > 0;
  const constructionTimeline = useConstructionTimeline(geogebraRuntime, currentConversationId);

  const modelState = useAssistantModelState({
    controller: assistantSessionController,
    selectedModel,
    thinkingEnabled,
  });
  const {
    changeModel,
    changeThinkingEffort,
    changeThinkingEnabled,
    getSelectedModelConfig,
    modelOptions,
    modelOptionsRef,
    refreshCatalog,
    restoreModel,
    selectedModelOption,
    thinkingSupported,
  } = modelState;
  const supportsImages = selectedModelOption ? selectedModelOption.capabilities.includes("imageInput") : true;
  // Resolved during bootstrap, so this is stable for the life of the renderer.
  const API_ORIGIN = backendOrigin();
  const { authSessionRef } = useLocalSession({
    localAuthToken: backendAuthToken(),
  });
  const blackboard = useConversationBlackboard({
    apiOrigin: API_ORIGIN,
    authSessionRef,
    conversationId: currentConversationId,
    loadFailedMessage: t("blackboard.loadFailed"),
  });
  const panelWindow = usePanelWindow(panelView, interaction.mode === "window");
  const { panelRef, collapsed, setCollapsed } = panelWindow;
  const transitionLanguage = useAssistantLanguageTransition(panelRef, Boolean(reduceMotion));
  const problemBank = useProblemBankPanel({
    panelRef,
    reduceMotion: Boolean(reduceMotion),
    moveDragging: panelWindow.moveDragging,
    prepareOpen: () => {
      setCollapsed(false);
      setConversationDrawerOpen(false);
      setBlackboardOpen(false);
    },
    onRestoreComposerFocus: () => setComposerFocusSignal((signal) => signal + 1),
  });
  const {
    closeForComposer: closeProblemBankForComposer,
    closePanel: closeProblemBank,
    movePanel,
    open: problemBankOpen,
    openPanel: openProblemBank,
    restoreAfterClose: restorePanelAfterProblemBankClose,
    setOpen: setProblemBankOpen,
    triggerRef: problemBankTriggerRef,
  } = problemBank;
  const {
    messages,
    setMessages,
    sendMessage,
    retry,
    canRetry,
    stop,
    status,
    error,
    backendRuntime,
    pendingToolApprovals,
    respondToToolApproval,
  } = useAgentRunChat({
    geogebraRuntime,
    apiOrigin: API_ORIGIN,
    getAuthToken: () => authSessionRef.current.token,
    getModel: () => assistantSessionController.getSnapshot().model,
    getModelConfig: getSelectedModelConfig,
    getModelProvider: (model) => modelOptionsRef.current.find((option) => option.id === model)?.provider ?? "deepseek",
    // Auto and Thinking both request provider reasoning so the streamed
    // reasoning deltas can be shown in the transcript. Instant is the only
    // mode that explicitly suppresses the provider's reasoning channel.
    getThinking: () => assistantSessionController.getSnapshot().thinkingEnabled,
    getThinkingEffort: () => assistantSessionController.getSnapshot().thinkingEffort,
    onRendererToolSettled: (toolName) => {
      if (isCanvasMutatingToolName(toolName)) {
        turnMutatedCanvasRef.current = true;
      }
      if (toolName === "resetCanvas") {
        resetChoiceScenarioBaselines();
      }
      onRefreshSelection?.("tool-complete");
    },
    locale: i18n.language.startsWith("en") ? "en-US" : "zh-CN",
    onFinish: () => {
      pendingFusionSelectionRef.current = null;
      fusionController.completeActiveTurn();
      if (turnMutatedCanvasRef.current) {
        constructionTimeline.recordTurnCheckpoints({
          preXml: preTurnCanvasXmlRef.current,
          initialLabel: t("timeline.initialStep"),
          formatTurnLabel: (step) => t("timeline.turnStep", { step }),
        });
      }
      preTurnCanvasXmlRef.current = null;
      turnMutatedCanvasRef.current = false;
      void conversationHistory.load(true);
      if (blackboardOpen) void blackboard.load();
    },
    onRestore: (run) => {
      const restoredModel = modelOptionsRef.current.find(
        (option) =>
          (option.id === run.modelId || option.callName === run.modelId) && option.provider === run.modelProvider,
      );
      assistantSessionController.restore({
        conversationId: run.conversationId,
        title: run.prompt.replace(/\s+/g, " ").trim().slice(0, 80),
        model: restoredModel?.id,
        thinkingEnabled: run.thinking === true,
        thinkingEffort: run.thinkingEffort ?? undefined,
      });
      if (restoredModel) restoreModel(restoredModel.id);
      assistantRuntimeRef.current?.thread.composer.setText(run.prompt);
    },
  });
  const isStreaming = status === "streaming" || status === "submitted";
  const sendAssistantMessage = useCallback(
    async (
      nextSubmission: {
        text?: string;
        files?: Array<{ type: "file"; filename?: string; mediaType: string; url: string }>;
      },
      conversationId: string,
    ) => {
      turnMutatedCanvasRef.current = false;
      preTurnCanvasXmlRef.current = geogebraRuntime.ready ? (geogebraRuntime.getCanvasXml() ?? null) : null;
      const text = nextSubmission.text?.trim() ?? "";
      const files = nextSubmission.files ?? [];
      if (text) {
        await sendMessage({ text, files }, { body: { conversationId } });
      } else {
        await sendMessage({ files }, { body: { conversationId } });
      }
    },
    [geogebraRuntime, sendMessage],
  );
  const retryAssistantRun = useCallback(async () => {
    turnMutatedCanvasRef.current = false;
    preTurnCanvasXmlRef.current = geogebraRuntime.ready ? (geogebraRuntime.getCanvasXml() ?? null) : null;
    return retry();
  }, [geogebraRuntime, retry]);
  const submission = useAssistantSubmission({
    controller: assistantSessionController,
    assistantThreadId,
    currentConversationId,
    isStreaming,
    t,
    send: sendAssistantMessage,
    retry: retryAssistantRun,
    setError: setSubmissionError,
  });
  const { retryFailedRun, submit: submitAssistantSubmission, submitPrompt } = submission;
  const { runtime: assistantRuntime, resetComposer: resetAssistantComposer } = useAssistantRuntimeBridge({
    threadId: assistantThreadId,
    messages,
    status,
    error,
    isStreaming,
    stop,
    submit: submitAssistantSubmission,
    fusionController,
    t,
    runtimeRef: assistantRuntimeRef,
    pendingFusionSelectionRef,
  });

  const { mcp, restoreConversationRef: restoreDebugConversationRef } = useAssistantDebugMcp({
    geogebraRuntime,
    authToken: () => authSessionRef.current.token ?? undefined,
    conversationId: currentConversationId,
    assistantThreadId,
    panelView,
    isStreaming,
    getModelConfig: getSelectedModelConfig,
    submitPrompt,
    setMessages,
    controller: assistantSessionController,
    refreshCatalog,
    showChat: () => setPanelView("chat"),
  });

  function restartOnboardingTour() {
    closeFusionPanel({ restoreFocus: false });
    setPanelView("chat");
    closeProblemBank();
    setConversationDrawerOpen(false);
    setBlackboardOpen(false);
    if (interaction.mode === "fusion" && !fusionController.visible) {
      fusionController.summonComposer();
    }
    onboarding.restart();
  }

  const onboardingSteps: Step[] = [
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="history"]') ?? null,
      title: t("tour.historyTitle"),
      content: t("tour.historyDescription"),
      placement: "bottom",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="new-conversation"]') ?? null,
      title: t("tour.newConversationTitle"),
      content: t("tour.newConversationDescription"),
      placement: "bottom",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="blackboard"]') ?? null,
      title: t("tour.blackboardTitle"),
      content: t("tour.blackboardDescription"),
      placement: "bottom",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="problem-bank"]') ?? null,
      title: t("tour.problemBankTitle"),
      content: t("tour.problemBankDescription"),
      placement: "bottom",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="language"]') ?? null,
      title: t("tour.languageTitle"),
      content: t("tour.languageDescription"),
      placement: "bottom",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="settings"]') ?? null,
      title: t("tour.settingsTitle"),
      content: t("tour.settingsDescription"),
      placement: "bottom-end",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="model"]') ?? null,
      title: t("tour.modelTitle"),
      content: t("tour.modelDescription"),
      placement: "top",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="attachments"]') ?? null,
      title: t("tour.attachmentsTitle"),
      content: t("tour.attachmentsDescription"),
      placement: "top",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-thinking-tour="thinking"]') ?? null,
      title: t("tour.thinkingTitle"),
      content: t("tour.thinkingDescription"),
      placement: "top",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="send"]') ?? null,
      title: t("tour.sendTitle"),
      content: t("tour.sendDescription"),
      placement: "top",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
    {
      target: () => panelRef.current?.querySelector<HTMLElement>('[data-copilot-tour="minimize"]') ?? null,
      title: t("tour.minimizeTitle"),
      content: t("tour.minimizeDescription"),
      placement: "bottom-end",
      skipBeacon: true,
      buttons: ["back", "skip", "primary"],
    },
  ];
  const resolveConversationModel = useCallback(
    (storedModel: string) => resolveConversationModelId(modelOptionsRef.current, storedModel),
    [modelOptionsRef],
  );
  const conversationHistory = useConversations({
    geogebraRuntime,
    apiOrigin: API_ORIGIN,
    authSessionRef,
    isStreaming,
    setMessages,
    sessionController: assistantSessionController,
    resolveModel: resolveConversationModel,
    // The assistant-ui ThreadPrimitive.Viewport owns auto-scroll. Conversation
    // switches also remount the viewport through its conversation key below.
    followLatest: () => undefined,
    onSelect: () => {
      void resetAssistantComposer();
      fusionController.resetTurns();
      resetChoiceScenarioBaselines();
      constructionTimeline.clear();
      setConversationDrawerOpen(false);
      setBlackboardOpen(false);
    },
    onDelete: (conversation) => {
      if (assistantSessionController.deleteConversation(conversation.id) !== "current") return;
      setMessages([]);
      void resetAssistantComposer();
      setBlackboardOpen(false);
      fusionController.resetTurns();
      resetChoiceScenarioBaselines();
      constructionTimeline.clear();
    },
    messages,
    conversationId: currentConversationId,
    model: selectedModel,
    title: currentConversationTitle,
    t,
  });
  const {
    conversations,
    loading: conversationHistoryLoading,
    error: conversationHistoryError,
    selectingId: selectingConversationId,
    deletingId: deletingConversationId,
  } = conversationHistory;
  restoreDebugConversationRef.current = conversationHistory.restore;
  const fusionPanelState = useAssistantFusionPanel({
    mode: interaction.mode,
    reduceMotion: Boolean(reduceMotion),
    panelView,
    conversationDrawerOpen,
    blackboardOpen,
    problemBankOpen,
    onLoadHistory: () => {
      void conversationHistory.load();
    },
    onLoadBlackboard: () => {
      void blackboard.load();
    },
    onOpenProblemBank: openProblemBank,
    onApplyWindowState: (windowState) => {
      setCollapsed(false);
      setPanelView(windowState.panelView);
      setConversationDrawerOpen(windowState.conversationDrawerOpen);
      setBlackboardOpen(windowState.blackboardOpen);
      setProblemBankOpen(windowState.problemBankOpen);
    },
    onModeChanged: () => {
      pendingFusionSelectionRef.current = null;
    },
  });
  const {
    activePanel: fusionPanel,
    open: openFusionPanel,
    close: closeFusionPanel,
    toggle: toggleFusionPanel,
  } = fusionPanelState;
  const panelTitle =
    panelView === "chat"
      ? currentConversationTitle || (currentConversationId ? t("history.untitled") : t("history.newConversation"))
      : t("settings.title");
  const backendRuntimeError =
    backendRuntime?.state === "exited" || backendRuntime?.state === "unreachable"
      ? (backendRuntime.error ?? t("errors.backendUnavailable"))
      : null;
  const toastError =
    backendRuntimeError ??
    (error ? formatAgentRunError(error, t) : (submissionError ?? conversationHistoryError ?? blackboard.error));
  function openConversationHistory() {
    setBlackboardOpen(false);
    setConversationDrawerOpen(true);
    void conversationHistory.load();
  }

  function startNewConversation() {
    if (isStreaming) return;
    const transition = assistantSessionController.beginNewConversation();
    assistantSessionController.commitNewConversation(transition);
    setMessages([]);
    void resetAssistantComposer();
    setConversationDrawerOpen(false);
    setBlackboardOpen(false);
    fusionController.resetTurns();
    resetChoiceScenarioBaselines();
    constructionTimeline.clear();
  }

  function toggleBlackboard() {
    if (suppressBlackboardToggleRef.current) {
      suppressBlackboardToggleRef.current = false;
      return;
    }
    if (blackboardOpen) {
      setBlackboardOpen(false);
      return;
    }
    setConversationDrawerOpen(false);
    setBlackboardOpen(true);
    void blackboard.load();
  }

  function togglePanelView() {
    closeProblemBank();
    setCollapsed(false);
    setConversationDrawerOpen(false);
    setBlackboardOpen(false);
    setPanelView((view) => (view === "chat" ? "user" : "chat"));
  }

  function openModelSettings() {
    setSettingsTabRequest((current) => ({ tab: "model", version: (current?.version ?? 0) + 1 }));
    if (interaction.mode === "fusion") {
      const trigger = document.querySelector<HTMLButtonElement>('[data-copilot-tour="fusion-settings"]');
      openFusionPanel("settings", trigger);
      return;
    }
    closeProblemBank();
    setCollapsed(false);
    setConversationDrawerOpen(false);
    setBlackboardOpen(false);
    setPanelView("user");
  }

  function readCurrentComposerText(): string {
    try {
      const state = assistantRuntime.thread.composer.getState();
      return typeof state?.text === "string" ? state.text : "";
    } catch {
      return "";
    }
  }

  const focusActiveComposerSurface = useCallback(() => {
    if (interaction.mode === "fusion") {
      closeFusionPanel({ restoreFocus: false });
      if (fusionController.visible) {
        fusionController.summonAt(fusionController.composerPoint);
      } else {
        fusionController.summonComposer();
      }
      return;
    }
    closeProblemBankForComposer();
  }, [closeFusionPanel, closeProblemBankForComposer, fusionController, interaction.mode]);

  function useProblemInComposer(problem: string) {
    setSubmissionError(null);
    const existing = readCurrentComposerText();
    const nextText = existing.trim() ? `${existing.trimEnd()}\n\n${problem}` : problem;
    assistantRuntime.thread.composer.setText(nextText);
    focusActiveComposerSurface();
  }

  function handoffProblemFromBank(payload: ProblemHandoffPayload) {
    setSubmissionError(null);
    const existing = readCurrentComposerText();
    const nextText = composeProblemHandoffDraft(existing, payload, {
      canvasInstruction: t("problemBank.canvasAnalysisInstruction"),
      mediaReferencesLabel: t("problemBank.mediaReferences"),
    });
    assistantRuntime.thread.composer.setText(nextText);
    focusActiveComposerSurface();
  }

  const insertComposerSnippet = useCallback(
    (snippet: string) => {
      const trimmed = snippet.trim();
      if (!trimmed) return;
      const runtime = assistantRuntimeRef.current;
      if (!runtime) return;
      let existing = "";
      try {
        const state = runtime.thread.composer.getState();
        existing = typeof state?.text === "string" ? state.text : "";
      } catch {
        existing = "";
      }
      const separator = existing && !/\s$/.test(existing) ? " " : "";
      runtime.thread.composer.setText(`${existing}${separator}${trimmed} `);
      if (interaction.mode === "fusion") {
        focusActiveComposerSurface();
      } else {
        setComposerFocusSignal((signal) => signal + 1);
      }
    },
    [focusActiveComposerSurface, interaction.mode],
  );

  const composerInsertContext = useMemo(
    () => ({
      insertText: insertComposerSnippet,
    }),
    [insertComposerSnippet],
  );

  const handleTrySampleConstruction = (prompt: string) => {
    setSubmissionError(null);
    if (hasConfiguredProvider && canvasReady && !isStreaming) {
      void submitPrompt(prompt);
      return;
    }
    assistantRuntime.thread.composer.setText(prompt);
    setComposerFocusSignal((signal) => signal + 1);
    if (interaction.mode === "fusion" && !fusionController.visible) {
      fusionController.summonComposer();
    }
  };

  const joyrideReady = shouldAutoLaunchOnboardingTour({
    onboardingReady: onboarding.ready === true,
    hasConfiguredProvider,
    setupDismissed: onboarding.setupDismissed,
    explicitlyRequested: onboarding.explicitlyRequested,
  });

  const showFirstRunSetup = shouldShowFirstRunSetup({
    onboardingReady: onboarding.ready,
    hasConfiguredProvider,
    setupDismissed: onboarding.setupDismissed,
  });
  const firstRunSetupNode = showFirstRunSetup ? (
    <FirstRunSetupCard
      hasConfiguredProvider={hasConfiguredProvider}
      compact={interaction.mode === "fusion"}
      onOpenModelSettings={openModelSettings}
      onTrySample={handleTrySampleConstruction}
      onStartTour={restartOnboardingTour}
      onDismiss={onboarding.dismissSetup}
    />
  ) : null;

  const timelineBarNode =
    constructionTimeline.checkpoints.length >= 2 ? (
      <ConstructionTimelineBar
        checkpoints={constructionTimeline.checkpoints}
        activeIndex={constructionTimeline.activeIndex}
        busy={constructionTimeline.busy}
        error={constructionTimeline.error}
        disabled={isStreaming || !canvasReady}
        variant={interaction.mode === "fusion" ? "floating" : "inline"}
        onPrev={() => {
          void constructionTimeline.goPrev();
        }}
        onNext={() => {
          void constructionTimeline.goNext();
        }}
        onReturnToLatest={() => {
          void constructionTimeline.returnToLatest();
        }}
      />
    ) : null;

  const toolApprovalContext = useMemo(
    () => ({
      pendingApprovals: pendingToolApprovals,
      respondToApproval: respondToToolApproval,
    }),
    [pendingToolApprovals, respondToToolApproval],
  );

  if (interaction.mode === "fusion") {
    return (
      <GeoChatComposerInsertContext.Provider value={composerInsertContext}>
        <GeoChatToolApprovalContext.Provider value={toolApprovalContext}>
          <AssistantRuntimeProvider runtime={assistantRuntime}>
            <AssistantFusionSurface
              transition={modeTransition.transition}
              surface={{
                controller: fusionController,
                messages,
                status,
                error: toastError,
                canvasReady,
                supportsImages,
                timelineBar: timelineBarNode,
                firstRunSetup: firstRunSetupNode,
                modelLabel: selectedModelOption?.label ?? selectedModel,
                modelControl: (
                  <ModelMenu
                    value={selectedModel}
                    models={modelOptions}
                    disabled={isStreaming}
                    thinkingEnabled={thinkingEnabled}
                    thinkingSupported={thinkingSupported}
                    thinkingEffort={thinkingEffort}
                    configuredProviders={configuredProviders}
                    onOpenModelSettings={openModelSettings}
                    onConfigureProvider={() => openModelSettings()}
                    portalContainer={() => document.body}
                    onChange={changeModel}
                    onThinkingEnabledChange={changeThinkingEnabled}
                    onThinkingEffortChange={changeThinkingEffort}
                    tourId="fusion-model"
                    compact
                  />
                ),
                selectionContext,
                onRefreshSelection,
                activePanel: fusionPanel,
                languageControl: <LanguageButton tooltipPlacement="left" />,
                onPrepareSubmit: (selectionObjectNames) => {
                  pendingFusionSelectionRef.current = selectionObjectNames;
                },
                onClearSubmissionError: () => setSubmissionError(null),
                onAttachmentError: (message) => {
                  pendingFusionSelectionRef.current = null;
                  setSubmissionError(message);
                },
                onOpenModelSettings: openModelSettings,
                canRetry,
                onRetry: retryFailedRun,
                onOpenHistory: (trigger) =>
                  toggleFusionPanel("history", trigger, () => {
                    void conversationHistory.load();
                  }),
                onOpenTranscript: (trigger) => toggleFusionPanel("transcript", trigger),
                onNewConversation: () => {
                  closeFusionPanel({ restoreFocus: false });
                  startNewConversation();
                },
                onOpenBlackboard: (trigger) =>
                  toggleFusionPanel("blackboard", trigger, () => {
                    void blackboard.load();
                  }),
                onOpenProblemBank: (trigger) => toggleFusionPanel("problem-bank", trigger),
                onOpenSettings: (trigger) => toggleFusionPanel("settings", trigger),
                onSwitchToWindow: (origin) => {
                  modeTransition.requestMode("window", origin);
                },
              }}
              overlays={{
                activePanel: fusionPanel,
                panelTitle,
                isStreaming,
                conversationHistory: {
                  conversations,
                  loading: conversationHistoryLoading,
                  selectingId: selectingConversationId,
                  deletingId: deletingConversationId,
                  error: conversationHistoryError,
                  select: conversationHistory.select,
                  remove: conversationHistory.remove,
                },
                currentConversationId,
                blackboard,
                onClose: closeFusionPanel,
                onUseProblem: useProblemInComposer,
                onHandoffProblem: handoffProblemFromBank,
                settings: (
                  <SettingsPanel
                    mcp={mcp}
                    onRestartTour={restartOnboardingTour}
                    thinkingEnabled={thinkingEnabled}
                    thinkingSupported={thinkingSupported}
                    thinkingEffort={thinkingEffort}
                    modelLabel={selectedModelOption?.label ?? selectedModel}
                    requestedTab={settingsTabRequest}
                  />
                ),
                onboardingReady: joyrideReady,
                onCompleteOnboarding: onboarding.complete,
              }}
            />
          </AssistantRuntimeProvider>
        </GeoChatToolApprovalContext.Provider>
      </GeoChatComposerInsertContext.Provider>
    );
  }

  return (
    <GeoChatComposerInsertContext.Provider value={composerInsertContext}>
      <GeoChatToolApprovalContext.Provider value={toolApprovalContext}>
        <AssistantRuntimeProvider runtime={assistantRuntime}>
          <AssistantWindowSurface
            transition={modeTransition.transition}
            panelWindow={panelWindow}
            panelView={panelView}
            language={i18n.resolvedLanguage ?? i18n.language}
            panelTitle={panelTitle}
            collapsed={collapsed}
            isStreaming={isStreaming}
            blackboardOpen={blackboardOpen}
            problemBankOpen={problemBankOpen}
            reduceMotion={Boolean(reduceMotion)}
            assistantThreadId={assistantThreadId}
            canvasReady={canvasReady}
            supportsImages={supportsImages}
            firstRunSetup={firstRunSetupNode}
            timelineBar={timelineBarNode}
            composerFocusSignal={composerFocusSignal}
            submissionError={submissionError}
            toastError={toastError}
            conversationDrawer={{
              open: conversationDrawerOpen,
              interactionDisabled: isStreaming,
              loading: conversationHistoryLoading,
              selectingId: selectingConversationId,
              deletingId: deletingConversationId,
              error: conversationHistoryError,
              conversations,
              currentConversationId,
              onClose: () => setConversationDrawerOpen(false),
              onSelect: (conversation) => void conversationHistory.select(conversation),
              onDelete: conversationHistory.remove,
            }}
            blackboardDrawer={{
              open: blackboardOpen,
              conversationId: currentConversationId,
              loading: blackboard.loading,
              error: blackboard.error,
              entries: blackboard.entries,
              onClose: () => setBlackboardOpen(false),
              onRefresh: () => void blackboard.load(),
            }}
            settings={{
              mcp,
              onRestartTour: restartOnboardingTour,
              thinkingEnabled,
              thinkingSupported,
              thinkingEffort,
              modelLabel: selectedModelOption?.label ?? selectedModel,
              requestedTab: settingsTabRequest,
            }}
            modelMenu={{
              value: selectedModel,
              models: modelOptions,
              disabled: isStreaming,
              thinkingEnabled,
              thinkingSupported,
              thinkingEffort,
              configuredProviders,
              onOpenModelSettings: openModelSettings,
              onConfigureProvider: () => openModelSettings(),
              portalContainer: () => panelRef.current?.parentElement ?? null,
              onChange: changeModel,
              onThinkingEnabledChange: changeThinkingEnabled,
              onThinkingEffortChange: changeThinkingEffort,
              tourId: "model",
            }}
            onboarding={{
              ready: joyrideReady,
              steps: onboardingSteps,
              complete: onboarding.complete,
            }}
            problemBank={{
              triggerRef: problemBankTriggerRef,
              preload: problemBank.preload,
              open: openProblemBank,
              close: closeProblemBank,
              restoreAfterClose: restorePanelAfterProblemBankClose,
              useProblem: useProblemInComposer,
              handoffProblem: handoffProblemFromBank,
            }}
            onHeaderPointerMove={movePanel}
            onPointerDownCapture={(event) => {
              if (!blackboardOpen || !(event.target instanceof Element)) return;
              if (event.target.closest("#copilot-blackboard-drawer")) return;
              if (event.target.closest("[data-copilot-blackboard-trigger]")) {
                suppressBlackboardToggleRef.current = true;
              }
              setBlackboardOpen(false);
            }}
            onOpenHistory={openConversationHistory}
            onNewConversation={startNewConversation}
            onToggleBlackboard={toggleBlackboard}
            onBlackboardPointerCancel={() => {
              suppressBlackboardToggleRef.current = false;
            }}
            onSwitchToFusion={(origin) => modeTransition.requestMode("fusion", origin)}
            onTransitionLanguage={transitionLanguage}
            onTogglePanelView={togglePanelView}
            onToggleCollapsed={() => {
              closeProblemBank();
              setConversationDrawerOpen(false);
              setBlackboardOpen(false);
              panelWindow.toggleCollapsed();
            }}
            onSubmitExample={(prompt) => {
              void submitPrompt(prompt);
            }}
            onClearSubmissionError={() => setSubmissionError(null)}
            onAttachmentError={setSubmissionError}
            onOpenModelSettings={openModelSettings}
          />
        </AssistantRuntimeProvider>
      </GeoChatToolApprovalContext.Provider>
    </GeoChatComposerInsertContext.Provider>
  );
}
