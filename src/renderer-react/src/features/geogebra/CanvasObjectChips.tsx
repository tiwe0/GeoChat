import { AtSignIcon, CrosshairIcon } from "lucide-react";
import { Box, Chip, IconButton, Stack, Tooltip } from "@mui/material";
import { createContext, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { useGeoGebraRuntime, type GeoGebraRuntimePort } from "../../geogebra/runtime";

export type GeoChatComposerInsertContextValue = {
  insertText: (snippet: string) => void;
};

export const GeoChatComposerInsertContext = createContext<GeoChatComposerInsertContextValue | null>(null);

const OBJECT_NAME_PATTERN = /^\p{L}(?:[\p{L}\p{Nd}']|_(?:\{[\p{L}\p{Nd}_']+\}|[\p{L}\p{Nd}']))*$/u;

export function extractGeoGebraObjectNames(
  sources: readonly (string | undefined | null)[],
  explicitNames: readonly (string | undefined | null)[] = [],
  limit = 12,
): string[] {
  const seen = new Set<string>();
  const add = (candidate: string | undefined | null) => {
    if (!candidate) return;
    const trimmed = candidate.trim().replace(/^@/, "");
    if (!trimmed || trimmed.length > 24 || !OBJECT_NAME_PATTERN.test(trimmed)) return;
    seen.add(trimmed);
  };

  for (const name of explicitNames) add(name);

  for (const text of sources) {
    if (!text) continue;
    // Match explicit @ObjectName mentions (including Greek, CJK, and safe _{...} subscripts)
    for (const match of text.matchAll(
      /(?:^|[\s(（,，;；:：])@(\p{L}(?:[\p{L}\p{Nd}']|_(?:\{[\p{L}\p{Nd}_']+\}|[\p{L}\p{Nd}']))*)(?=$|[\s)）,，;；:：.。!?！？、\]】])/gu,
    )) {
      add(match[1]);
    }
    // Match inline code spans that look like short GeoGebra identifiers (e.g. `A`, `c_1`, `O'`, `α`, `A_{1}`, `点A`)
    for (const match of text.matchAll(/`(\p{L}(?:[\p{L}\p{Nd}']|_(?:\{[\p{L}\p{Nd}_']+\}|[\p{L}\p{Nd}']))*)`/gu)) {
      const token = match[1];
      if (token && token.length <= 16 && !COMMON_NON_OBJECT_TOKENS.has(token.toLowerCase())) {
        add(token);
      }
    }
  }

  return Array.from(seen).slice(0, limit);
}

const COMMON_NON_OBJECT_TOKENS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "ok",
  "error",
  "text",
  "point",
  "line",
  "circle",
  "polygon",
  "segment",
  "vector",
  "angle",
  "conic",
  "plane",
  "sphere",
  "cube",
  "prism",
  "pyramid",
  "slider",
  "numeric",
  "boolean",
]);

export async function selectCanvasObject(runtime: GeoGebraRuntimePort | null, objectName: string): Promise<boolean> {
  const name = objectName.trim().replace(/^@/, "");
  if (!runtime?.ready || !OBJECT_NAME_PATTERN.test(name)) return false;
  if (typeof runtime.selectObjects === "function") {
    try {
      return await runtime.selectObjects([name]);
    } catch {
      return false;
    }
  }
  try {
    const result = await runtime.executeTool("executeGeoGebraCommands", {
      commands: [`SelectObjects(${name})`],
    });
    return Boolean(result && typeof result === "object" && (result as { ok?: unknown }).ok !== false);
  } catch {
    return false;
  }
}

export function CanvasObjectChips({
  objects,
  onInsertObject,
  tone = "default",
}: {
  objects: readonly string[];
  onInsertObject?: (objectName: string) => void;
  tone?: "default" | "chalk";
}) {
  const { t } = useTranslation();
  const runtime = useSafeGeoGebraRuntime();
  const composerInsert = useContext(GeoChatComposerInsertContext);
  const [activeObject, setActiveObject] = useState<string | null>(null);

  if (!objects.length) return null;

  const insertMention = (name: string) => {
    const mention = `@${name}`;
    if (onInsertObject) {
      onInsertObject(mention);
    } else {
      composerInsert?.insertText(mention);
    }
  };

  const handleSelect = (name: string) => {
    setActiveObject(name);
    void selectCanvasObject(runtime, name).finally(() => {
      globalThis.setTimeout(() => {
        setActiveObject((current) => (current === name ? null : current));
      }, 1200);
    });
  };

  const isChalk = tone === "chalk";

  return (
    <Stack
      direction="row"
      spacing={0.5}
      useFlexGap
      data-canvas-object-chips="true"
      sx={{ flexWrap: "wrap", alignItems: "center", pt: 0.25 }}
    >
      {objects.map((name) => {
        const focused = activeObject === name;
        return (
          <Box
            key={name}
            data-canvas-object-chip={name}
            sx={{
              display: "inline-flex",
              alignItems: "center",
              borderRadius: 1,
              border: 1,
              borderColor: isChalk
                ? focused
                  ? "#f7e7a8"
                  : "rgba(244, 241, 223, 0.28)"
                : focused
                  ? "primary.main"
                  : "divider",
              bgcolor: isChalk
                ? focused
                  ? "rgba(247, 231, 168, 0.16)"
                  : "rgba(4, 24, 18, 0.28)"
                : focused
                  ? "primary.light"
                  : "background.paper",
              overflow: "hidden",
            }}
          >
            <Tooltip title={t("canvasObjects.selectOnCanvas", { name })} arrow>
              <Chip
                size="small"
                clickable
                icon={<CrosshairIcon size={12} />}
                label={name}
                onClick={() => handleSelect(name)}
                sx={{
                  height: 22,
                  border: 0,
                  borderRadius: 0,
                  bgcolor: "transparent",
                  color: isChalk ? "#f7e7a8" : "text.primary",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                  fontSize: "0.72rem",
                  fontWeight: 650,
                  "& .MuiChip-icon": {
                    color: isChalk ? "#f7e7a8" : "primary.main",
                    ml: 0.5,
                  },
                  "& .MuiChip-label": { px: 0.65 },
                }}
              />
            </Tooltip>
            <Tooltip title={t("canvasObjects.insertMention", { name })} arrow>
              <IconButton
                size="small"
                aria-label={t("canvasObjects.insertMention", { name })}
                onClick={() => insertMention(name)}
                sx={{
                  width: 22,
                  height: 22,
                  borderRadius: 0,
                  borderLeft: 1,
                  borderColor: isChalk ? "rgba(244, 241, 223, 0.2)" : "divider",
                  color: isChalk ? "rgba(244, 241, 223, 0.8)" : "text.secondary",
                  "&:hover": {
                    bgcolor: isChalk ? "rgba(244, 241, 223, 0.12)" : "action.hover",
                    color: isChalk ? "#f7e7a8" : "primary.main",
                  },
                }}
              >
                <AtSignIcon size={11} />
              </IconButton>
            </Tooltip>
          </Box>
        );
      })}
    </Stack>
  );
}

function useSafeGeoGebraRuntime(): GeoGebraRuntimePort | null {
  try {
    return useGeoGebraRuntime();
  } catch {
    return null;
  }
}
