import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import type { GeoGebraRuntimePort } from "../../geogebra/runtime";
import { runRendererCanvasTransaction } from "../agent-run/toolWorker";

const logger = createStructuredLogger("geogebra.construction-timeline");

export const MAX_CONSTRUCTION_CHECKPOINTS = 30;

export type ConstructionCheckpoint = {
  id: string;
  step: number;
  label: string;
  xml: string;
  createdAt: number;
  isInitial?: boolean;
};

export type ConstructionTimelineState = {
  checkpoints: readonly ConstructionCheckpoint[];
  activeIndex: number;
};

export const EMPTY_CONSTRUCTION_TIMELINE: ConstructionTimelineState = {
  checkpoints: [],
  activeIndex: -1,
};

const CANVAS_MUTATING_TOOLS = new Set([
  "executeGeoGebraCommands",
  "resetCanvas",
  "setPerspective",
  "setTextStyle",
  "setValue",
]);

export function isCanvasMutatingToolName(toolName: string): boolean {
  return CANVAS_MUTATING_TOOLS.has(toolName);
}

export function appendConstructionCheckpoint(
  state: ConstructionTimelineState,
  input: { xml: string; label?: string; id?: string; createdAt?: number; isInitial?: boolean },
  maxCheckpoints = MAX_CONSTRUCTION_CHECKPOINTS,
): ConstructionTimelineState {
  const xml = input.xml.trim();
  if (!xml) return state;

  // If the user scrubbed back to an earlier step and a new construction turn
  // happens, branch cleanly from the currently active checkpoint.
  const base =
    state.activeIndex >= 0 && state.activeIndex < state.checkpoints.length - 1
      ? state.checkpoints.slice(0, state.activeIndex + 1)
      : [...state.checkpoints];

  const previous = base.at(-1);
  if (previous && previous.xml === xml) return state;

  const nextStep = input.isInitial ? 0 : (previous?.step ?? 0) + 1;
  const entry: ConstructionCheckpoint = {
    id: input.id ?? `checkpoint-${nextStep}-${input.createdAt ?? Date.now()}`,
    step: nextStep,
    label: input.label?.trim() || `Step ${nextStep}`,
    xml,
    createdAt: input.createdAt ?? Date.now(),
    ...(input.isInitial ? { isInitial: true } : {}),
  };

  const combined = [...base, entry];
  const limit = Math.max(1, maxCheckpoints);
  const trimmed = combined.length > limit ? combined.slice(combined.length - limit) : combined;
  return {
    checkpoints: trimmed,
    activeIndex: trimmed.length - 1,
  };
}

export function nextConstructionTurnStep(state: ConstructionTimelineState): number {
  const branch =
    state.activeIndex >= 0 && state.activeIndex < state.checkpoints.length - 1
      ? state.checkpoints.slice(0, state.activeIndex + 1)
      : state.checkpoints;
  const previous = branch.at(-1);
  return (previous?.step ?? 0) + 1;
}

export function recordConstructionTurnCheckpoints(
  state: ConstructionTimelineState,
  input: {
    preXml: string | null | undefined;
    postXml: string | null | undefined;
    initialLabel: string;
    formatTurnLabel: (step: number) => string;
  },
  maxCheckpoints = MAX_CONSTRUCTION_CHECKPOINTS,
): ConstructionTimelineState {
  const postXml = input.postXml?.trim() ?? "";
  if (!postXml) return state;
  let next = state;
  const preXml = input.preXml?.trim() ?? "";
  if (next.checkpoints.length === 0 && preXml && preXml !== postXml) {
    next = appendConstructionCheckpoint(
      next,
      { xml: preXml, label: input.initialLabel, isInitial: true },
      maxCheckpoints,
    );
  }
  const step = nextConstructionTurnStep(next);
  return appendConstructionCheckpoint(next, { xml: postXml, label: input.formatTurnLabel(step) }, maxCheckpoints);
}

export function clampTimelineIndex(state: ConstructionTimelineState, targetIndex: number): number {
  if (!state.checkpoints.length) return -1;
  return Math.max(0, Math.min(state.checkpoints.length - 1, Math.trunc(targetIndex)));
}

export async function restoreTimelineCheckpoint(
  runtime: GeoGebraRuntimePort,
  checkpoint: ConstructionCheckpoint,
): Promise<{ ok: boolean; error?: string | null }> {
  if (!runtime.ready) return { ok: false, error: null };
  try {
    return await runRendererCanvasTransaction(
      runtime,
      {
        label: `timeline:restore:${checkpoint.id}`,
        supersedeKey: "timeline:restore",
      },
      async (execute) => {
        const result = await execute("__restoreCanvasXml", { xml: checkpoint.xml });
        if (!result.ok) {
          return { ok: false, error: result.error ?? "GeoGebra checkpoint restore failed." };
        }
        return { ok: true, error: null };
      },
    );
  } catch (caughtError) {
    logger.warn("timeline_restore_failed", "GEOGEBRA_TIMELINE_RESTORE_FAILED", { error: caughtError });
    return {
      ok: false,
      error: caughtError instanceof Error ? caughtError.message : String(caughtError),
    };
  }
}

export type ConstructionTimelineController = {
  checkpoints: readonly ConstructionCheckpoint[];
  activeIndex: number;
  busy: boolean;
  error: string | null;
  latestCheckpointXml: string | null;
  recordCurrentCanvas: (label?: string) => void;
  recordXmlSnapshot: (xml: string, label?: string, options?: { isInitial?: boolean }) => void;
  recordTurnCheckpoints: (input: {
    preXml: string | null | undefined;
    initialLabel: string;
    formatTurnLabel: (step: number) => string;
  }) => void;
  goToStep: (index: number) => Promise<boolean>;
  goPrev: () => Promise<boolean>;
  goNext: () => Promise<boolean>;
  returnToLatest: () => Promise<boolean>;
  clear: () => void;
};

export function useConstructionTimeline(
  runtime: GeoGebraRuntimePort,
  conversationKey: string | null,
): ConstructionTimelineController {
  const [state, setState] = useState<ConstructionTimelineState>(EMPTY_CONSTRUCTION_TIMELINE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const navigationRunRef = useRef(0);
  const previousConversationKeyRef = useRef(conversationKey);

  useEffect(() => {
    if (previousConversationKeyRef.current === conversationKey) return;
    previousConversationKeyRef.current = conversationKey;
    navigationRunRef.current += 1;
    setState(EMPTY_CONSTRUCTION_TIMELINE);
    setBusy(false);
    setError(null);
  }, [conversationKey]);

  const recordXmlSnapshot = useCallback((xml: string, label?: string, options?: { isInitial?: boolean }) => {
    if (!xml.trim()) return;
    setState((current) => appendConstructionCheckpoint(current, { xml, label, isInitial: options?.isInitial }));
  }, []);

  const recordCurrentCanvas = useCallback(
    (label?: string) => {
      if (!runtime.ready) return;
      const xml = runtime.getCanvasXml();
      if (!xml?.trim()) return;
      setState((current) => appendConstructionCheckpoint(current, { xml, label }));
    },
    [runtime],
  );

  const recordTurnCheckpoints = useCallback(
    (input: { preXml: string | null | undefined; initialLabel: string; formatTurnLabel: (step: number) => string }) => {
      if (!runtime.ready) return;
      const postXml = runtime.getCanvasXml();
      if (!postXml?.trim()) return;
      setState((current) =>
        recordConstructionTurnCheckpoints(current, {
          preXml: input.preXml,
          postXml,
          initialLabel: input.initialLabel,
          formatTurnLabel: input.formatTurnLabel,
        }),
      );
    },
    [runtime],
  );

  const goToStep = useCallback(
    async (targetIndex: number) => {
      const current = stateRef.current;
      const clamped = clampTimelineIndex(current, targetIndex);
      if (clamped < 0) return false;
      const checkpoint = current.checkpoints[clamped];
      if (!checkpoint) return false;

      const runId = ++navigationRunRef.current;
      setBusy(true);
      setError(null);
      const result = await restoreTimelineCheckpoint(runtime, checkpoint);
      if (runId !== navigationRunRef.current) return false;
      setBusy(false);
      if (!result.ok) {
        if (result.error) setError(result.error);
        return false;
      }
      setState((prev) => ({
        ...prev,
        activeIndex: clampTimelineIndex(prev, clamped),
      }));
      return true;
    },
    [runtime],
  );

  const goPrev = useCallback(() => goToStep(stateRef.current.activeIndex - 1), [goToStep]);
  const goNext = useCallback(() => goToStep(stateRef.current.activeIndex + 1), [goToStep]);
  const returnToLatest = useCallback(() => goToStep(stateRef.current.checkpoints.length - 1), [goToStep]);

  const clear = useCallback(() => {
    navigationRunRef.current += 1;
    setState(EMPTY_CONSTRUCTION_TIMELINE);
    setBusy(false);
    setError(null);
  }, []);

  const latestCheckpointXml = state.checkpoints.at(-1)?.xml ?? null;

  return useMemo(
    () => ({
      checkpoints: state.checkpoints,
      activeIndex: state.activeIndex,
      busy,
      error,
      latestCheckpointXml,
      recordCurrentCanvas,
      recordXmlSnapshot,
      recordTurnCheckpoints,
      goToStep,
      goPrev,
      goNext,
      returnToLatest,
      clear,
    }),
    [
      busy,
      clear,
      error,
      goNext,
      goPrev,
      goToStep,
      latestCheckpointXml,
      recordCurrentCanvas,
      recordTurnCheckpoints,
      recordXmlSnapshot,
      returnToLatest,
      state.activeIndex,
      state.checkpoints,
    ],
  );
}
