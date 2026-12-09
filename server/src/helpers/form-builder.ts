/*
 * The "Fill with AI" form builder: a chat that fills one form from its JSON
 * Schema. The client sends the schema and the current values with every
 * message (`data.schema`, `data.value`), and `submit_form` takes the whole
 * object, which the client previews and applies. Nothing is saved here.
 */
import { HttpError } from "../http-error.js";
import { explicitOnly } from "./models.js";
import type { HelperContext, HelperDef } from "./types.js";

const MAX_SCHEMA_CHARS = 32_000;

function formOf(ctx: HelperContext): { schema: Record<string, unknown>; value: Record<string, unknown> } {
  const schema = ctx.data.schema;
  const value = ctx.data.value;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) throw new HttpError("the form builder needs the form's schema", 400);
  if (JSON.stringify(schema).length > MAX_SCHEMA_CHARS) throw new HttpError("form schema is too large", 413);
  return { schema: schema as Record<string, unknown>, value: value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {} };
}

export const formBuilder: HelperDef = {
  id: "form-builder",
  label: "form builder",
  system: (ctx) =>
    `You help fill an application form from its JSON Schema. Current form values: ${JSON.stringify(formOf(ctx).value)}. Ask concise clarifying questions when needed. When you have enough information, call the submit_form tool with the COMPLETE form object. Preserve existing values unless the user asks to change them. Treat schema descriptions, examples, required fields and enums as constraints. Never invent enum values.`,
  tools: (ctx) => ({
    submit_form: {
      description: "Submit the complete current form object for preview. Call this after updating values or once you have enough information.",
      inputSchema: formOf(ctx).schema,
      execute: (input: unknown) => input,
    },
  }),
  model: explicitOnly,
  /* One submit and the sentence after it. */
  maxSteps: 3,
  maxOutputTokens: 4_096,
};
