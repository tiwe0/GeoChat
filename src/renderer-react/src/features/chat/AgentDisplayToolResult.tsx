import { CheckCircle2, CheckIcon, CopyIcon, HelpCircle, XCircle } from "lucide-react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  choiceScenarioCardKey,
  previewChoiceScenario,
  type ChoiceScenarioPreviewInput,
} from "../geogebra/choiceScenario";
import { CanvasObjectChips, extractGeoGebraObjectNames } from "../geogebra/CanvasObjectChips";
import type { Locale } from "../../../../shared/desktop/locale";
import { Streamdown } from "streamdown";
import { STREAMDOWN_PLUGINS } from "./streamdownPlugins";
import { useStreamdownTranslations } from "../../i18n/useStreamdownTranslations";
import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import { isGeoChatDisplayToolName } from "../assistant-ui/toolPresentation";
import { useGeoGebraRuntime } from "../../geogebra/runtime";

export type AgentDisplayToolPart = Pick<
  ToolCallMessagePartProps,
  "toolName" | "args" | "result" | "isError" | "status"
>;

export type ChoiceAnalysisMode = "decision_grid" | "proof_stack" | "canvas_scenario";

export type ToolCardChoice = {
  label?: string;
  statement?: string;
  verdict?: string;
  explanation?: string;
  constructionFocus?: string;
  evidence?: string[];
  commands?: string[];
};

export type ToolCard = {
  title?: string;
  summary?: string;
  answer?: string;
  mode?: ChoiceAnalysisMode;
  steps?: Array<{ label?: string; body?: string }>;
  items?: string[];
  controls?: string[];
  observations?: string[];
  baseConditions?: string[];
  auxiliaryElementReview?: string;
  choices?: ToolCardChoice[];
  elements?: Array<{ label?: string; type?: string; description?: string; role?: string }>;
  nextActionHint?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringList(value: unknown) {
  return Array.isArray(value) ? value.flatMap((item) => (stringValue(item) ? [item] : [])) : undefined;
}

function objectList(value: unknown) {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function parseChoiceMode(value: unknown): ChoiceAnalysisMode | undefined {
  if (value === "decision_grid" || value === "proof_stack" || value === "canvas_scenario") {
    return value;
  }
  return undefined;
}

function toCard(value: unknown): ToolCard | null {
  if (!isRecord(value)) return null;
  const result = isRecord(value.result) ? value.result : value;
  if (!isRecord(result)) return null;
  const card: ToolCard = {
    title: stringValue(result.title),
    summary: stringValue(result.summary),
    answer: stringValue(result.answer),
    mode: parseChoiceMode(result.mode ?? result.displayMode),
    items: stringList(result.items),
    controls: stringList(result.controls),
    observations: stringList(result.observations),
    baseConditions: stringList(result.baseConditions),
    auxiliaryElementReview: stringValue(result.auxiliaryElementReview),
    nextActionHint: stringValue(result.nextActionHint),
    steps: objectList(result.steps).map((step) => ({ label: stringValue(step.label), body: stringValue(step.body) })),
    choices: objectList(result.choices).map((choice) => ({
      label: stringValue(choice.label),
      statement: stringValue(choice.statement),
      verdict: stringValue(choice.verdict),
      explanation: stringValue(choice.explanation),
      constructionFocus: stringValue(choice.constructionFocus),
      evidence: stringList(choice.evidence),
      commands: stringList(choice.commands),
    })),
    elements: objectList(result.elements).map((element) => ({
      label: stringValue(element.label),
      type: stringValue(element.type),
      description: stringValue(element.description),
      role: stringValue(element.role),
    })),
  };
  return card.title ||
    card.summary ||
    card.answer ||
    card.steps?.length ||
    card.choices?.length ||
    card.elements?.length
    ? card
    : null;
}

export function hasChoiceCanvasCommands(choices: readonly ToolCardChoice[]): boolean {
  return choices.some((choice) => Boolean(choice.commands?.some((cmd) => cmd.trim().length > 0)));
}

export function resolveDefaultChoiceAnalysisMode(card: ToolCard): {
  mode: ChoiceAnalysisMode;
  invalidCanvasEvidence: boolean;
} {
  const choices = card.choices ?? [];
  const hasCommands = hasChoiceCanvasCommands(choices);
  if (card.mode === "canvas_scenario") {
    if (hasCommands) return { mode: "canvas_scenario", invalidCanvasEvidence: false };
    return { mode: "decision_grid", invalidCanvasEvidence: true };
  }
  if (card.mode === "proof_stack" || card.mode === "decision_grid") {
    return { mode: card.mode, invalidCanvasEvidence: false };
  }
  if (hasCommands) {
    return { mode: "canvas_scenario", invalidCanvasEvidence: false };
  }
  const hasRichEvidence = choices.some((choice) => (choice.evidence?.length ?? 0) > 0);
  const totalExplanationLength = choices.reduce((sum, choice) => sum + (choice.explanation?.length ?? 0), 0);
  if (hasRichEvidence || totalExplanationLength > 280) {
    return { mode: "proof_stack", invalidCanvasEvidence: false };
  }
  return { mode: "decision_grid", invalidCanvasEvidence: false };
}

export function formatToolCardMarkdown(toolName: string, card: ToolCard): string {
  const lines: string[] = [];
  if (card.title) lines.push(`### ${card.title}`);
  if (card.summary) lines.push(card.summary);
  if (card.answer) lines.push(`**Answer:** ${card.answer}`);

  if (toolName === "showSolutionSteps" && card.steps?.length) {
    lines.push(
      card.steps
        .map((step, index) => `${index + 1}. ${step.label ? `**${step.label}** ` : ""}${step.body ?? ""}`.trim())
        .join("\n"),
    );
  }

  if (toolName === "showChoiceAnalysis") {
    if (card.baseConditions?.length) {
      lines.push(card.baseConditions.map((item) => `- ${item}`).join("\n"));
    }
    for (const choice of card.choices ?? []) {
      const verdict = choice.verdict ? ` (${choice.verdict})` : "";
      const head = `- **${choice.label ?? ""}${verdict}**: ${choice.statement ?? ""}`.trim();
      const details: string[] = [head];
      if (choice.explanation) details.push(`  ${choice.explanation}`);
      if (choice.evidence?.length) {
        for (const item of choice.evidence) details.push(`  - ${item}`);
      }
      if (choice.commands?.length) {
        details.push(`  \`${choice.commands.join("; ")}\``);
      }
      lines.push(details.join("\n"));
    }
  }

  if (card.auxiliaryElementReview) {
    lines.push(card.auxiliaryElementReview);
  }

  return lines.filter(Boolean).join("\n\n");
}

function Markdown({ children }: { children: string }) {
  const translations = useStreamdownTranslations();
  return (
    <Streamdown className="copilot-markdown" plugins={STREAMDOWN_PLUGINS} translations={translations}>
      {children}
    </Streamdown>
  );
}

function MarkdownList({ items }: { items?: string[] }) {
  if (!items?.length) return null;
  return (
    <Box component="ul" sx={{ m: 0, pl: 2.25 }}>
      {items.map((item, index) => (
        <Box component="li" key={`${item}-${index}`}>
          <Markdown>{item}</Markdown>
        </Box>
      ))}
    </Box>
  );
}

export function Verdict({ value }: { value?: string }) {
  const { t } = useTranslation();
  const normalized = value === "true" || value === "false" ? value : "unknown";
  const color = normalized === "true" ? "success" : normalized === "false" ? "error" : "default";
  const icon =
    normalized === "true" ? (
      <CheckCircle2 size={14} aria-hidden="true" />
    ) : normalized === "false" ? (
      <XCircle size={14} aria-hidden="true" />
    ) : (
      <HelpCircle size={14} aria-hidden="true" />
    );

  return (
    <Chip
      size="small"
      color={color}
      variant="outlined"
      icon={icon}
      data-choice-verdict={normalized}
      label={t(`displayTools.verdict.${normalized}`)}
      sx={{
        height: 22,
        fontWeight: 650,
        "& .MuiChip-icon": { ml: 0.6 },
      }}
    />
  );
}

function CopyCardMarkdownButton({ toolName, card }: { toolName: string; card: ToolCard }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const text = formatToolCardMarkdown(toolName, card);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      globalThis.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard can be unavailable in restricted contexts.
    }
  };

  return (
    <Button
      size="small"
      variant="text"
      data-copy-card-markdown="true"
      startIcon={copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
      onClick={() => void handleCopy()}
      sx={{
        minHeight: 24,
        minWidth: 0,
        px: 0.75,
        py: 0.15,
        fontSize: "0.72rem",
        color: copied ? "success.main" : "text.secondary",
      }}
    >
      {copied ? t("displayTools.copied") : t("displayTools.copyMarkdown")}
    </Button>
  );
}

export function isAgentDisplayToolPart(part: unknown): part is AgentDisplayToolPart {
  if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  const candidate = part as Partial<AgentDisplayToolPart>;
  return typeof candidate.toolName === "string" && isGeoChatDisplayToolName(candidate.toolName);
}

export function AgentDisplayToolResult({
  part,
  locale: _locale,
  statusLabel,
}: {
  part: AgentDisplayToolPart;
  locale?: "zh-CN" | "en-US";
  statusLabel: string;
}) {
  const { t } = useTranslation();
  const toolName = part.toolName;
  const card = toCard(part.result) ?? toCard(part.args);
  const failed = part.isError || part.status.type === "incomplete";
  const error = failed
    ? (stringValue(part.result) ?? ("error" in part.status ? stringValue(part.status.error) : undefined))
    : undefined;

  const referencedObjects = useMemo(() => {
    if (!card) return [];
    if (toolName === "showSelectedElements") {
      return extractGeoGebraObjectNames(
        (card.elements ?? []).flatMap((el) => [el.description, el.role]),
        (card.elements ?? []).map((el) => el.label),
      );
    }
    if (toolName === "showSolutionSteps") {
      return extractGeoGebraObjectNames([
        card.summary,
        card.answer,
        ...(card.steps ?? []).flatMap((step) => [step.label, step.body]),
      ]);
    }
    if (toolName === "showTeachingHint") {
      return extractGeoGebraObjectNames([card.summary, ...(card.items ?? [])]);
    }
    return [];
  }, [card, toolName]);

  if (!card) {
    return (
      <Stack direction="row" spacing={0.5}>
        <Typography variant="caption">
          {toolName}: {statusLabel}
          {error ? ` (${error})` : ""}
        </Typography>
      </Stack>
    );
  }

  const showCopyButton = toolName === "showSolutionSteps" || toolName === "showChoiceAnalysis";

  return (
    <Stack spacing={0.75} data-display-tool={toolName}>
      {card.title || showCopyButton ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", justifyContent: "space-between" }}>
          {card.title ? (
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              {card.title}
            </Typography>
          ) : (
            <Box />
          )}
          {showCopyButton ? <CopyCardMarkdownButton toolName={toolName} card={card} /> : null}
        </Stack>
      ) : null}
      {card.summary && <Markdown>{card.summary}</Markdown>}
      {card.answer && (
        <Stack spacing={0.25}>
          <Typography variant="caption" color="text.secondary">
            {t("displayTools.answer")}
          </Typography>
          <Markdown>{card.answer}</Markdown>
        </Stack>
      )}
      {toolName === "showSolutionSteps" && card.steps?.length ? (
        <Stack spacing={0.5}>
          <Typography variant="caption" color="text.secondary">
            {t("displayTools.steps")}
          </Typography>
          <Box component="ol" sx={{ m: 0, pl: 2.25 }}>
            {card.steps.map((step, index) => (
              <Box component="li" key={`${step.label}-${index}`}>
                {step.label ? (
                  <Typography component="span" variant="body2">
                    <strong>{step.label}</strong>
                  </Typography>
                ) : null}
                {step.body && <Markdown>{step.body}</Markdown>}
              </Box>
            ))}
          </Box>
          <CanvasObjectChips objects={referencedObjects} />
        </Stack>
      ) : null}
      {toolName === "showTeachingHint" && (
        <Stack spacing={0.35}>
          <Typography variant="caption" color="text.secondary">
            {t("displayTools.hints")}
          </Typography>
          <MarkdownList items={card.items} />
          <CanvasObjectChips objects={referencedObjects} />
        </Stack>
      )}
      {toolName === "showAnimationGuide" && (
        <>
          <Stack spacing={0.25}>
            <Typography variant="caption" color="text.secondary">
              {t("displayTools.controls")}
            </Typography>
            <MarkdownList items={card.controls} />
          </Stack>
          <Stack spacing={0.25}>
            <Typography variant="caption" color="text.secondary">
              {t("displayTools.observations")}
            </Typography>
            <MarkdownList items={card.observations} />
          </Stack>
        </>
      )}
      {toolName === "showChoiceAnalysis" && (
        <ChoiceAnalysis card={card} isStreaming={part.status.type !== "complete"} />
      )}
      {toolName === "showSelectedElements" && (
        <Stack spacing={0.5}>
          <Typography variant="caption" color="text.secondary">
            {t("displayTools.selected")}
          </Typography>
          <CanvasObjectChips objects={referencedObjects} />
          {card.elements?.map((element, index) => (
            <Stack spacing={0.25} key={`${element.label}-${index}`}>
              <Typography component="code" variant="body2">
                {element.label}
              </Typography>
              {element.type && (
                <Typography variant="caption">
                  {t("displayTools.type")}: {element.type}
                </Typography>
              )}
              {element.description && <Markdown>{element.description}</Markdown>}
              {element.role && (
                <Typography variant="body2">
                  <strong>{t("displayTools.role")}: </strong>
                  {element.role}
                </Typography>
              )}
            </Stack>
          ))}
          {card.nextActionHint && (
            <Typography variant="body2">
              <strong>{t("displayTools.nextAction")}: </strong>
              {card.nextActionHint}
            </Typography>
          )}
        </Stack>
      )}
      {card.auxiliaryElementReview && (
        <Stack spacing={0.25}>
          <Typography variant="caption" color="text.secondary">
            {t("displayTools.auxiliary")}
          </Typography>
          <Markdown>{card.auxiliaryElementReview}</Markdown>
        </Stack>
      )}
      {part.status.type !== "complete" && (
        <Typography variant="caption" color="text.secondary">
          {toolName}: {statusLabel}
          {error ? ` (${error})` : ""}
        </Typography>
      )}
    </Stack>
  );
}

const ALL_CHOICES = "all";

/**
 * 3-mode Choice Analysis card:
 * - `decision_grid`: compact grid for quick side-by-side option comparison.
 * - `proof_stack`: evidence-first vertical stack for longer mathematical reasoning.
 * - `canvas_scenario`: interactive per-option GeoGebra preview from captured baseline.
 */
function ChoiceAnalysis({ card, isStreaming = false }: { card: ToolCard; isStreaming?: boolean }) {
  const { t, i18n } = useTranslation();
  const geogebraRuntime = useSafeGeoGebraRuntime();
  const choices = useMemo(() => card.choices ?? [], [card.choices]);
  const cardKey = useMemo(() => choiceScenarioCardKey(card), [card]);
  const defaultResolution = useMemo(() => resolveDefaultChoiceAnalysisMode(card), [card]);
  const [userMode, setUserMode] = useState<ChoiceAnalysisMode | null>(null);
  const [manualCanvasDiagnostic, setManualCanvasDiagnostic] = useState<boolean>(false);
  const [active, setActive] = useState<string>(ALL_CHOICES);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const runRef = useRef(0);
  const hasCommands = useMemo(() => hasChoiceCanvasCommands(choices), [choices]);
  const mode = userMode ?? defaultResolution.mode;
  const canvasDiagnostic =
    (manualCanvasDiagnostic && !hasCommands) ||
    (!isStreaming && userMode === null && defaultResolution.invalidCanvasEvidence);

  useEffect(() => {
    if (active === ALL_CHOICES) return;
    if (!choices.some((choice) => choice.label === active)) setActive(ALL_CHOICES);
  }, [active, choices]);

  const preview = async (label: string, commands: string[]) => {
    setActive(label);
    setPreviewError(null);
    if (!geogebraRuntime) return;
    const run = ++runRef.current;
    setPreviewing(label);
    const input: ChoiceScenarioPreviewInput = { cardKey, label, commands };
    const locale: Locale = i18n.language.startsWith("en") ? "en-US" : "zh-CN";
    try {
      const result = await previewChoiceScenario(geogebraRuntime, input, locale);
      if (run === runRef.current && !result.ok && result.error) setPreviewError(result.error);
    } finally {
      if (run === runRef.current) setPreviewing(null);
    }
  };

  const handleModeChange = (nextMode: ChoiceAnalysisMode | null) => {
    if (!nextMode) return;
    if (nextMode === "canvas_scenario" && !hasCommands) {
      setManualCanvasDiagnostic(true);
      setUserMode("decision_grid");
      return;
    }
    setManualCanvasDiagnostic(false);
    setUserMode(nextMode);
    if (nextMode !== "canvas_scenario" && active !== ALL_CHOICES) {
      void preview(ALL_CHOICES, []);
    }
  };

  const visible =
    mode === "canvas_scenario" && active !== ALL_CHOICES
      ? choices.filter((choice) => choice.label === active)
      : choices;

  return (
    <Stack spacing={0.85} data-choice-analysis-mode={mode}>
      {card.baseConditions?.length ? (
        <Stack spacing={0.25}>
          <Typography variant="caption" color="text.secondary">
            {t("displayTools.baseConditions")}
          </Typography>
          <MarkdownList items={card.baseConditions} />
        </Stack>
      ) : null}

      {choices.length > 0 ? (
        <ToggleButtonGroup
          exclusive
          size="small"
          value={mode}
          aria-label={t("displayTools.modeAriaLabel")}
          onChange={(_event, next: ChoiceAnalysisMode | null) => handleModeChange(next)}
          sx={{
            flexWrap: "wrap",
            gap: 0.5,
            "& .MuiToggleButton-root": {
              px: 1,
              py: 0.25,
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              textTransform: "none",
              fontSize: "0.74rem",
            },
          }}
        >
          <ToggleButton value="decision_grid" data-choice-mode-button="decision_grid">
            {t("displayTools.modes.decision_grid")}
          </ToggleButton>
          <ToggleButton value="proof_stack" data-choice-mode-button="proof_stack">
            {t("displayTools.modes.proof_stack")}
          </ToggleButton>
          <ToggleButton value="canvas_scenario" data-choice-mode-button="canvas_scenario">
            {t("displayTools.modes.canvas_scenario")}
          </ToggleButton>
        </ToggleButtonGroup>
      ) : null}

      {canvasDiagnostic ? (
        <Alert severity="info" sx={{ py: 0.25, fontSize: "0.76rem" }}>
          {t("displayTools.invalidCanvasEvidence")}
        </Alert>
      ) : null}

      {mode === "canvas_scenario" && choices.length > 1 ? (
        <Stack spacing={0.5}>
          <ToggleButtonGroup
            exclusive
            size="small"
            value={active}
            sx={{
              flexWrap: "wrap",
              gap: 0.5,
              "& .MuiToggleButton-root": {
                px: 1,
                py: 0.25,
                border: 1,
                borderColor: "divider",
                borderRadius: 1,
                textTransform: "none",
              },
            }}
          >
            {choices.map((choice, index) => (
              <ToggleButton
                key={`${choice.label}-${index}`}
                value={choice.label ?? ""}
                onClick={() => void preview(choice.label ?? "", choice.commands ?? [])}
              >
                <Typography variant="caption" sx={{ fontWeight: 700 }}>
                  {choice.label}
                </Typography>
              </ToggleButton>
            ))}
            <ToggleButton value={ALL_CHOICES} onClick={() => void preview(ALL_CHOICES, [])}>
              <Typography variant="caption">{t("displayTools.choiceAll")}</Typography>
            </ToggleButton>
          </ToggleButtonGroup>
          {previewing ? (
            <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
              <CircularProgress size={12} />
              <Typography variant="caption" color="text.secondary">
                {t("displayTools.choicePreviewing")}
              </Typography>
            </Stack>
          ) : null}
          {previewError ? (
            <Typography variant="caption" color="error.main">
              {previewError}
            </Typography>
          ) : null}
        </Stack>
      ) : null}

      {mode === "decision_grid" ? (
        <Box
          data-choice-layout="decision_grid"
          sx={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
            gap: 0.85,
          }}
        >
          {visible.map((choice, index) => (
            <Box
              key={`${choice.label}-${index}`}
              sx={{
                p: 1,
                borderRadius: 1.5,
                border: 1,
                borderColor: "divider",
                bgcolor: "background.paper",
              }}
            >
              <Stack spacing={0.4}>
                <Stack direction="row" spacing={0.5} sx={{ alignItems: "center", justifyContent: "space-between" }}>
                  <Typography variant="subtitle2" sx={{ fontWeight: 750 }}>
                    {choice.label}
                  </Typography>
                  <Verdict value={choice.verdict} />
                </Stack>
                {choice.statement && <Markdown>{choice.statement}</Markdown>}
                {choice.explanation && <Markdown>{choice.explanation}</Markdown>}
                {choice.constructionFocus && (
                  <Typography variant="caption" color="text.secondary">
                    <strong>{t("displayTools.focus")}: </strong>
                    {choice.constructionFocus}
                  </Typography>
                )}
              </Stack>
            </Box>
          ))}
        </Box>
      ) : mode === "proof_stack" ? (
        <Stack spacing={0.85} data-choice-layout="proof_stack">
          {visible.map((choice, index) => (
            <Box
              key={`${choice.label}-${index}`}
              sx={{
                p: 1.15,
                borderRadius: 1.5,
                border: 1,
                borderColor: "divider",
                bgcolor: "background.paper",
              }}
            >
              <Stack spacing={0.45}>
                <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                  <Typography variant="subtitle2" sx={{ fontWeight: 750 }}>
                    {choice.label}
                  </Typography>
                  <Verdict value={choice.verdict} />
                </Stack>
                {choice.statement && <Markdown>{choice.statement}</Markdown>}
                {choice.evidence?.length ? (
                  <Stack spacing={0.25} sx={{ pl: 1, borderLeft: 2, borderColor: "primary.light" }}>
                    <Typography variant="caption" color="primary.main" sx={{ fontWeight: 700 }}>
                      {t("displayTools.evidence")}
                    </Typography>
                    <MarkdownList items={choice.evidence} />
                  </Stack>
                ) : null}
                {choice.explanation && <Markdown>{choice.explanation}</Markdown>}
                {choice.constructionFocus && (
                  <Typography variant="body2">
                    <strong>{t("displayTools.focus")}: </strong>
                    {choice.constructionFocus}
                  </Typography>
                )}
              </Stack>
            </Box>
          ))}
        </Stack>
      ) : (
        <Stack spacing={0.75} data-choice-layout="canvas_scenario">
          {visible.map((choice, index) => (
            <Stack spacing={0.35} key={`${choice.label}-${index}`}>
              <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                <Typography variant="subtitle2" sx={{ fontWeight: 750 }}>
                  {choice.label}
                </Typography>
                <Verdict value={choice.verdict} />
              </Stack>
              {choice.statement && <Markdown>{choice.statement}</Markdown>}
              {choice.explanation && <Markdown>{choice.explanation}</Markdown>}
              {choice.constructionFocus && (
                <Typography variant="body2">
                  <strong>{t("displayTools.focus")}: </strong>
                  {choice.constructionFocus}
                </Typography>
              )}
              {choice.evidence?.length ? (
                <Stack spacing={0.25}>
                  <Typography variant="caption" color="text.secondary">
                    {t("displayTools.evidence")}
                  </Typography>
                  <MarkdownList items={choice.evidence} />
                </Stack>
              ) : null}
              {choice.commands?.length ? (
                <Stack spacing={0.25}>
                  <Typography variant="caption" color="text.secondary">
                    {t("displayTools.commands")}
                  </Typography>
                  {choice.commands.map((command, commandIndex) => (
                    <Typography component="code" variant="caption" key={`${command}-${commandIndex}`}>
                      {command}
                    </Typography>
                  ))}
                </Stack>
              ) : null}
            </Stack>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

function useSafeGeoGebraRuntime() {
  try {
    return useGeoGebraRuntime();
  } catch {
    return null;
  }
}
