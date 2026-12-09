import type { FunctionCallArgsByName } from "./functioncalls";
import type { FunctionCallLocale, FunctionCallToolName } from "./functioncall-types";
import { FUNCTION_CALL_INPUT_JSON_SCHEMAS } from "./functioncall-schemas/index";
import { auxiliaryElementReviewDescriptionEn, executeCommandsDescriptionEn } from "./functioncall-schemas/shared";
import type {
  FunctionCallInputJsonSchema,
  FunctionCallInputJsonSchemaOptions,
  JsonSchemaProperty,
} from "./functioncall-schemas/types";

export { FUNCTION_CALL_INPUT_JSON_SCHEMAS } from "./functioncall-schemas/index";
export type {
  FunctionCallInputJsonSchema,
  FunctionCallInputJsonSchemaOptions,
  JsonSchemaProperty,
} from "./functioncall-schemas/types";

const auditPropertiesEn = {
  reason: {
    type: "string",
    nullable: true,
    description:
      "Required. Explain why this tool call is needed at this moment, including the decision basis for this turn.",
  },
  intendedOutcome: {
    type: "string",
    nullable: true,
    description: "Explain the concrete result expected from this tool call.",
  },
  nextExpectedAction: {
    type: "string",
    nullable: true,
    description: "Explain the expected next action after the tool completes.",
  },
} as const satisfies Record<string, JsonSchemaProperty>;

const FUNCTION_CALL_INPUT_JSON_SCHEMA_ENGLISH_OVERRIDES = {
  searchGeoGebraCommands: {
    query:
      "GeoGebra command search keywords. Prefer the user's construction intent in English when the UI language is English. When tags are omitted, search text across all commands.",
    tags: "Optional exact tag filters. Domain tags use category:*, behavior tags use capability:*, and risk tags use risk:*; examples include category:geometry, category:3d, capability:create, capability:measure, capability:relation, capability:transform, capability:label, capability:position, and capability:style. Native label offset has no command or capability:label-position tag. Omit tags for a global text search.",
    tagMatch:
      "How multiple tags are matched: any accepts at least one tag and all requires every tag. Defaults to any.",
  },
  readBlackboard: {
    categories: "Read only these blackboard categories. When omitted, read all active entries.",
  },
  patchBlackboard: {
    ops: "Controlled blackboard patch operations. Save only durable context needed for later reasoning or drawing, such as original problem, givens, goal, math conclusions, construction plan, failed attempts, and teaching notes.",
  },
  listSkills: {
    category: "Optional skill category filter, for example high-school-solid-geometry.",
    source: "Optional skill source filter.",
    limit: "Maximum number of skill summaries to return.",
  },
  searchSkills: {
    query: "Skill search keywords from the problem topic, math domain, construction goal, or explanation goal.",
    category: "Optional category filter.",
    tags: "Optional tags to prioritize.",
    limit: "Maximum number of matching skills to return.",
  },
  loadSkill: {
    name: "Skill name to load. It must come from listSkills or searchSkills results; pass a name, not a path, and do not invent missing skills.",
  },
  createGeometryPlan: {
    recipeId:
      "Construction recipe ID, for example function.parabola.vertex, function.intersections, or conic.ellipse.foci-point.",
    inputs: "Structured inputs for the recipe, such as expressions, focus coordinates, or object names.",
    sourceText:
      "Original problem statement or local problem text. The backend conservatively extracts expressions, coordinates, and recipe parameters from it.",
  },
  executeAdvancedDrawingCommand: {
    name: "Advanced drawing command name. Use only commands unlocked by the loaded skills and listed in the current skill packet.",
    args: 'Structured arguments for the advanced drawing command. Numbers are backend compile-time literals; object-name fields are GeoGebra symbols; expressions must be tagged as { kind: "ggb_expr", expr: "...", evaluation: "dynamic" | "snapshot" }. dynamic preserves GeoGebra dependencies; snapshot compiles through CopyFreeObject(expr). Nested advanced drawing commands are forbidden.',
  },
  executeGeoGebraCommands: {
    commands: executeCommandsDescriptionEn,
  },
  configureGeoGebraAnimation: {
    object:
      "Existing free numeric, angle, or slider object controlled through the public GeoGebra Applet setValue API.",
    from: "Start value. In continuous mode, the value keeps increasing or decreasing from here.",
    to: "Reference end value; it must differ from from. In continuous mode, to - from defines the change per reference duration rather than a stopping point.",
    durationMs:
      "Reference duration in milliseconds from from to to. In continuous mode, each duration advances by another to - from without wrapping. Defaults to 20000; use roughly 12000-30000 for observable teaching animation.",
    mode: "Playback mode: once stops at the end, loop wraps to the start, ping_pong reverses at each endpoint, and continuous keeps moving beyond to for clocks, orbits, and ongoing simulations.",
    easing:
      "Interpolation easing. Use linear for uniform or periodic motion and ease_in_out when the endpoints deserve extra observation time. Continuous mode always uses linear motion to remain monotonic.",
    autoplay:
      "Whether to play immediately after configuration. Defaults to true; use false only when the user explicitly asks to inspect the initial state or start playback manually.",
  },
  controlGeoGebraAnimation: {
    action:
      "play resumes from current progress; pause preserves progress; stop preserves the current value; reset returns to from.",
    objects: "Objects previously configured with configureGeoGebraAnimation.",
  },
  inspectGeoGebraObjects: {
    objects:
      "GeoGebra object names to inspect through public Applet APIs. Returns available type, value, coordinates, visibility, and animation state fields.",
  },
  sceneReport: {
    include:
      "Optional scene report sections to include: viewport, style, bbox, deps. Omit to include all core sections.",
    objects: "Optional GeoGebra object names to focus on; omit to inspect up to 100 objects on the canvas.",
  },
  checkLayout: {
    objects:
      "Optional text or object names to check for layout overlap, clipping, and viewport fit; omit to check all visible text objects.",
  },
  captureFrames: {
    count: "Number of animation frames to sample (2 to 8, default 4).",
    intervalMs: "Sampling interval between consecutive frames in milliseconds (100 to 2000, default 500).",
  },
  setTextStyle: {
    objects:
      "Existing GeoGebra text object names (1 to 32). Only text objects are supported, not ordinary geometric object labels.",
    fontSize: "Target font size from 8 to 96.",
    bold: "Whether to use bold font style (default false).",
    italic: "Whether to use italic font style (default false).",
    serif: "Whether to use serif font style (default false).",
  },
  resetCanvas: {
    perspective:
      "Optional GeoGebra SetPerspective view or layout to switch to after reset. Defaults to G for Graphics; use T for 3D Graphics.",
  },
  showChoiceAnalysis: {
    title: "Choice analysis card title.",
    summary:
      "Summarize the shared stem conditions first, and explain how they form the common base construction for every choice.",
    answer: "Final selected option labels, such as A, BD, or ACD; explain if the answer cannot be determined.",
    baseConditions: "Shared conditions from the problem stem. Do not include a choice-specific claim here.",
    displayMode:
      "Recommended display mode. For choice or multiple-choice prompts, default to single_active_choice and do not use text_only to avoid option-level canvas scenarios. single_active_choice means the main canvas should focus on one choice at a time; compare_choices means text or small previews can compare choices; text_only is only for cards that truly do not need canvas switching.",
    choices:
      "Analyze A/B/C/D separately. Do not mix the construction, reasoning, or verdict for multiple choices into one choice item.",
    auxiliaryElementReview: auxiliaryElementReviewDescriptionEn,
    choiceFields: {
      label: "Choice label.",
      statement: "The original claim or statement for this choice.",
      verdict: "true=correct, false=incorrect, unknown=not directly confirmed by the current information or canvas.",
      explanation:
        "Reasoning for this choice only, explaining how it follows from the shared conditions or is refuted by a counterexample.",
      constructionFocus:
        "The choice-specific auxiliary construction or canvas layer to highlight, such as A_aux1 or B_mark1. This must be non-empty for choice or multiple-choice prompts.",
      evidence: "Key math facts, canvas objects, or verification results supporting this verdict.",
      commands:
        "Executable GeoGebra commands for this choice scenario only, starting from the shared base construction. This must be non-empty for choice or multiple-choice prompts. When the user selects the choice, the frontend restores the base canvas and runs these commands. Do not include commands for other choices or reference objects private to another choice. For parameter-based choices, prefer parameter-domain slices, level curves, special-value/counterexample lines, extrema slices, or verification objects.",
    },
  },
  showSelectedElements: {
    title: "Selected elements card title.",
    summary:
      "Summarize which canvas objects the user has currently selected, and state that follow-up requests will refer to these objects by default.",
    elements:
      "Objects currently selected by the user in the GeoGebra canvas. label must be the real GeoGebra object name, such as A, lineAB, or poly1.",
    elementFields: {
      label: "GeoGebra object name.",
      type: "Object type, such as point, line, segment, polygon, circle, or function.",
      description: "What this object means in the current problem or canvas.",
      role: "How follow-up requests should refer to it, such as point to move, segment to modify, or object to verify.",
    },
    nextActionHint:
      "Tell the user they can continue by asking to move, delete, rename, or construct around these selected objects.",
  },
  setFinished: {
    summary:
      "Final concise user-facing summary for this run. Call only after canvas construction, verification, and required explanation are complete.",
  },
  setPerspective: {
    mode: [
      "GeoGebra SetPerspective text, code, layout, or toggle.",
      "View letters: A=Algebra, B=Probability Calculator, C=CAS, D=Graphics 2, G=Graphics, L=Construction Protocol, P=Properties, R=Data Analysis, S=Spreadsheet, T=3D Graphics.",
      "Use T for 3D Graphics.",
      "Examples: G, AG, AGS, S/G, S/(GA), +D, -D, +T, -T, +Tools, +Table, 1, 2, 3, 4, 5, 6.",
    ].join(" "),
  },
} as const;

function cloneFunctionCallInputJsonSchema<TToolName extends FunctionCallToolName>(
  toolName: TToolName,
): FunctionCallInputJsonSchema {
  return structuredClone(FUNCTION_CALL_INPUT_JSON_SCHEMAS[toolName]) as FunctionCallInputJsonSchema;
}

function withAuditDescriptions(schema: FunctionCallInputJsonSchema, locale?: FunctionCallLocale | null) {
  if (locale !== "en-US") return schema;
  for (const [key, property] of Object.entries(auditPropertiesEn)) {
    schema.properties[key] = { ...schema.properties[key], description: property.description };
  }
  return schema;
}

function withRequiredReason(schema: FunctionCallInputJsonSchema) {
  const required = schema.required ?? [];
  if (!required.includes("reason")) {
    schema.required = [...required, "reason"];
  }
  return schema;
}

function localizedFunctionCallInputJsonSchema<TToolName extends FunctionCallToolName>(
  toolName: TToolName,
  locale?: FunctionCallLocale | null,
): FunctionCallInputJsonSchema {
  const schema = withAuditDescriptions(cloneFunctionCallInputJsonSchema(toolName), locale);
  if (locale !== "en-US") return schema;
  const overrides = FUNCTION_CALL_INPUT_JSON_SCHEMA_ENGLISH_OVERRIDES;
  if (toolName === "searchGeoGebraCommands") {
    schema.properties.query = { ...schema.properties.query, description: overrides.searchGeoGebraCommands.query };
    schema.properties.tags = { ...schema.properties.tags, description: overrides.searchGeoGebraCommands.tags };
    schema.properties.tagMatch = {
      ...schema.properties.tagMatch,
      description: overrides.searchGeoGebraCommands.tagMatch,
    };
  }
  if (toolName === "readBlackboard") {
    schema.properties.categories = {
      ...schema.properties.categories,
      description: overrides.readBlackboard.categories,
    };
  }
  if (toolName === "patchBlackboard") {
    schema.properties.ops = { ...schema.properties.ops, description: overrides.patchBlackboard.ops };
  }
  if (toolName === "listSkills") {
    schema.properties.category = { ...schema.properties.category, description: overrides.listSkills.category };
    schema.properties.source = { ...schema.properties.source, description: overrides.listSkills.source };
    schema.properties.limit = { ...schema.properties.limit, description: overrides.listSkills.limit };
  }
  if (toolName === "searchSkills") {
    schema.properties.query = { ...schema.properties.query, description: overrides.searchSkills.query };
    schema.properties.category = { ...schema.properties.category, description: overrides.searchSkills.category };
    schema.properties.tags = { ...schema.properties.tags, description: overrides.searchSkills.tags };
    schema.properties.limit = { ...schema.properties.limit, description: overrides.searchSkills.limit };
  }
  if (toolName === "loadSkill") {
    schema.properties.name = { ...schema.properties.name, description: overrides.loadSkill.name };
  }
  if (toolName === "createGeometryPlan") {
    schema.properties.recipeId = { ...schema.properties.recipeId, description: overrides.createGeometryPlan.recipeId };
    schema.properties.inputs = { ...schema.properties.inputs, description: overrides.createGeometryPlan.inputs };
    schema.properties.sourceText = {
      ...schema.properties.sourceText,
      description: overrides.createGeometryPlan.sourceText,
    };
  }
  if (toolName === "executeAdvancedDrawingCommand") {
    schema.properties.name = { ...schema.properties.name, description: overrides.executeAdvancedDrawingCommand.name };
    schema.properties.args = { ...schema.properties.args, description: overrides.executeAdvancedDrawingCommand.args };
  }
  if (toolName === "executeGeoGebraCommands") {
    schema.properties.commands = {
      ...schema.properties.commands,
      description: overrides.executeGeoGebraCommands.commands,
    };
  }
  if (toolName === "configureGeoGebraAnimation") {
    for (const [key, description] of Object.entries(overrides.configureGeoGebraAnimation)) {
      schema.properties[key] = { ...schema.properties[key], description };
    }
  }
  if (toolName === "controlGeoGebraAnimation") {
    for (const [key, description] of Object.entries(overrides.controlGeoGebraAnimation)) {
      schema.properties[key] = { ...schema.properties[key], description };
    }
  }
  if (toolName === "inspectGeoGebraObjects") {
    schema.properties.objects = { ...schema.properties.objects, description: overrides.inspectGeoGebraObjects.objects };
  }
  if (toolName === "sceneReport") {
    schema.properties.include = { ...schema.properties.include, description: overrides.sceneReport.include };
    schema.properties.objects = { ...schema.properties.objects, description: overrides.sceneReport.objects };
  }
  if (toolName === "checkLayout") {
    schema.properties.objects = { ...schema.properties.objects, description: overrides.checkLayout.objects };
  }
  if (toolName === "captureFrames") {
    schema.properties.count = { ...schema.properties.count, description: overrides.captureFrames.count };
    schema.properties.intervalMs = { ...schema.properties.intervalMs, description: overrides.captureFrames.intervalMs };
  }
  if (toolName === "setTextStyle") {
    for (const [key, description] of Object.entries(overrides.setTextStyle)) {
      schema.properties[key] = { ...schema.properties[key], description };
    }
  }
  if (toolName === "resetCanvas") {
    schema.properties.perspective = {
      ...schema.properties.perspective,
      description: overrides.resetCanvas.perspective,
    };
  }
  if (toolName === "showSolutionSteps" || toolName === "showTeachingHint" || toolName === "showAnimationGuide") {
    schema.properties.auxiliaryElementReview = {
      ...schema.properties.auxiliaryElementReview,
      description: auxiliaryElementReviewDescriptionEn,
    };
  }
  if (toolName === "showChoiceAnalysis") {
    schema.properties.title = { ...schema.properties.title, description: overrides.showChoiceAnalysis.title };
    schema.properties.summary = { ...schema.properties.summary, description: overrides.showChoiceAnalysis.summary };
    schema.properties.answer = { ...schema.properties.answer, description: overrides.showChoiceAnalysis.answer };
    schema.properties.baseConditions = {
      ...schema.properties.baseConditions,
      description: overrides.showChoiceAnalysis.baseConditions,
    };
    schema.properties.displayMode = {
      ...schema.properties.displayMode,
      description: overrides.showChoiceAnalysis.displayMode,
    };
    schema.properties.auxiliaryElementReview = {
      ...schema.properties.auxiliaryElementReview,
      description: overrides.showChoiceAnalysis.auxiliaryElementReview,
    };
    schema.properties.choices = { ...schema.properties.choices, description: overrides.showChoiceAnalysis.choices };
    const choiceProperties = schema.properties.choices.items?.properties;
    if (choiceProperties) {
      for (const [key, description] of Object.entries(overrides.showChoiceAnalysis.choiceFields)) {
        const property = choiceProperties[key];
        if (property) choiceProperties[key] = { ...property, description };
      }
    }
  }
  if (toolName === "showSelectedElements") {
    schema.properties.title = { ...schema.properties.title, description: overrides.showSelectedElements.title };
    schema.properties.summary = { ...schema.properties.summary, description: overrides.showSelectedElements.summary };
    schema.properties.elements = {
      ...schema.properties.elements,
      description: overrides.showSelectedElements.elements,
    };
    schema.properties.nextActionHint = {
      ...schema.properties.nextActionHint,
      description: overrides.showSelectedElements.nextActionHint,
    };
    const elementProperties = schema.properties.elements.items?.properties;
    if (elementProperties) {
      for (const [key, description] of Object.entries(overrides.showSelectedElements.elementFields)) {
        const property = elementProperties[key];
        if (property) elementProperties[key] = { ...property, description };
      }
    }
  }
  if (toolName === "setPerspective") {
    schema.properties.mode = { ...schema.properties.mode, description: overrides.setPerspective.mode };
  }
  return schema;
}

export function getFunctionCallInputJsonSchema<TToolName extends FunctionCallToolName>(
  toolName: TToolName,
  locale?: FunctionCallLocale | null,
  options?: FunctionCallInputJsonSchemaOptions,
) {
  const schema = localizedFunctionCallInputJsonSchema(toolName, locale);
  return options?.requireReason ? withRequiredReason(schema) : schema;
}

export function getFunctionCallModelInputJsonSchema<TToolName extends FunctionCallToolName>(
  toolName: TToolName,
  locale?: FunctionCallLocale | null,
) {
  return getFunctionCallInputJsonSchema(toolName, locale, { requireReason: true });
}

export function isFunctionCallArgs<TToolName extends FunctionCallToolName>(
  toolName: TToolName,
  value: unknown,
): value is FunctionCallArgsByName[TToolName] {
  return validateJsonSchemaValue(getFunctionCallInputJsonSchema(toolName), value);
}

function validateJsonSchemaValue(schema: JsonSchemaProperty | FunctionCallInputJsonSchema, value: unknown): boolean {
  if (value === null) return Boolean("nullable" in schema && schema.nullable);
  if (schema.type === "array") {
    if (!Array.isArray(value)) return false;
    if (schema.minItems !== undefined && value.length < schema.minItems) return false;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    return schema.items ? value.every((item) => validateJsonSchemaValue(schema.items!, item)) : true;
  }
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    if (schema.additionalProperties === false && Object.keys(object).some((key) => !(key in properties))) return false;
    if (schema.required?.some((key) => !(key in object))) return false;
    return Object.entries(object).every(([key, item]) => {
      const childSchema = properties[key];
      return childSchema ? validateJsonSchemaValue(childSchema, item) : schema.additionalProperties !== false;
    });
  }
  if (schema.type === "string") {
    return (
      typeof value === "string" &&
      (schema.minLength === undefined || value.length >= schema.minLength) &&
      (schema.enum === undefined || schema.enum.includes(value))
    );
  }
  if (schema.type === "number") {
    return (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (schema.minimum === undefined || value >= schema.minimum) &&
      (schema.maximum === undefined || value <= schema.maximum)
    );
  }
  if (schema.type === "boolean") return typeof value === "boolean";
  return false;
}
