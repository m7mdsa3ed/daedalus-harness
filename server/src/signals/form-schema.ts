/*
 * The schema of a form schema: what a JSON Schema the builder edits may say,
 * written for the people and models who write one. Served as
 * `BUILDER_SCHEMAS.formSchema` (meta and node-types), and read by the builder's
 * JSON view as its field reference, completions and starting example. It is a
 * description, not a validator: `validate.ts` and the client's
 * `validateJsonSchema` decide what is refused.
 */
import type { JsonSchema } from "./schemas.js";

/* Inlined, not imported: schemas.ts imports this file, so its ANY_TYPE is not initialised yet here. */
const ANY_TYPE: JsonSchema["type"] = ["string", "number", "integer", "boolean", "array", "object", "null"];

const FIELD_TYPES = ["string", "number", "integer", "boolean", "array", "object"];

/** One field of a form: every key the builder understands, each explained. */
const FIELD: JsonSchema = {
  type: "object",
  title: "Field",
  description: "One input of the form. Its key in `properties` is the name the value is read by.",
  "x-hint": "Give every field a title and a description: the form shows both, and a model filling it reads them as instructions.",
  properties: {
    type: {
      title: "Type",
      type: "string",
      enum: FIELD_TYPES,
      description: "What kind of value it holds: string (text), number, integer, boolean (yes/no), array (a list) or object (a group of fields).",
      "x-hint": "Pick the narrowest that fits: integer over number for counts, an enum'd string over free text for a choice.",
      examples: ["string", "integer"],
    },
    title: { title: "Title", type: "string", description: "The label shown above the input.", examples: ["Customer email", "Priority"] },
    description: {
      title: "Description",
      type: "string",
      description: "One line under the label: what to enter and why. Models read it as the instruction for this field.",
      examples: ["Where we send the receipt", "1 is lowest, 5 is urgent"],
    },
    enum: {
      title: "Choices",
      type: "array",
      description: "Fixed choices; the input becomes a picker.",
      "x-hint": "Use for a value later steps branch on, so a Switch can match it exactly.",
      examples: [["low", "medium", "high"]],
    },
    default: { title: "Default", type: ANY_TYPE, description: "The value used when nothing is entered.", examples: ["medium", 3, false] },
    examples: { title: "Examples", type: "array", description: "Sample values shown as chips the user can click to fill the field.", examples: [["ada@example.com"]] },
    format: {
      title: "Format",
      type: "string",
      enum: ["email", "uri", "date", "date-time", "time", "uuid"],
      description: "A text field's shape; the form picks the matching input (email, link, date...).",
    },
    pattern: { title: "Pattern", type: "string", description: "A regular expression a text value must match.", examples: ["^[A-Z]{3}-\\d+$"] },
    minLength: { title: "Min length", type: "integer", description: "Fewest characters a text value may have.", examples: [1] },
    maxLength: { title: "Max length", type: "integer", description: "Most characters a text value may have.", examples: [280] },
    minimum: { title: "Minimum", type: "number", description: "Smallest number allowed.", examples: [0] },
    maximum: { title: "Maximum", type: "number", description: "Largest number allowed.", examples: [100] },
    items: { title: "Items", type: "object", description: "For a list (`type: array`): the schema of each item.", examples: [{ type: "string" }] },
    minItems: { title: "Min items", type: "integer", description: "Fewest items a list may have.", examples: [1] },
    properties: { title: "Fields", type: "object", description: "For a group (`type: object`): its fields, by name.", additionalProperties: true },
    required: { title: "Required fields", type: "array", description: "For a group: the names of the fields that must be filled.", examples: [["email"]] },
    "x-hint": { title: "Hint", type: "string", description: "A how-to line under the field, shown with a bulb (builder extension).", examples: ["Use the address on the invoice, not the login."] },
    "x-section": { title: "Section", type: "string", description: "Groups the field under this heading in the form; fields without one come first, and Advanced sits last and starts folded (builder extension).", examples: ["Delivery", "Advanced"] },
  },
};

export const FORM_SCHEMA_SCHEMA: JsonSchema = {
  type: "object",
  title: "Form schema",
  description:
    "A JSON Schema describing a form: the shape of a value somebody (or a model) fills in. The root is an object whose `properties` are the fields, in the order they are shown, and whose `required` lists the ones that must be filled.",
  "x-hint": "Start from the root object, add one field per value, mark what is required, and describe every field - the description is what a model follows.",
  properties: {
    type: { title: "Type", type: "string", enum: ["object"], description: "Always object at the root: a form is a group of fields.", default: "object" },
    title: { title: "Title", type: "string", description: "The form's name.", examples: ["Approval request"] },
    description: { title: "Description", type: "string", description: "What the form is for, shown above it.", examples: ["What the reviewer decided and why."] },
    properties: {
      title: "Fields",
      type: "object",
      description: "The fields, by name. Names are what later steps read (`last.object.<name>`), so keep them short and snake_case.",
      additionalProperties: FIELD,
      examples: [{ verdict: { type: "string", enum: ["approve", "changes"], title: "Verdict" }, summary: { type: "string", title: "Summary" } }],
    },
    required: { title: "Required fields", type: "array", items: { type: "string" }, description: "Names of the fields that must be filled.", examples: [["verdict"]] },
  },
  required: ["type", "properties"],
  examples: [
    {
      type: "object",
      title: "Review",
      properties: {
        verdict: { type: "string", title: "Verdict", enum: ["approve", "changes", "comment"], description: "The decision later steps branch on." },
        summary: { type: "string", title: "Summary", description: "Two sentences a person can read in the inbox.", maxLength: 400 },
        risk: { type: "integer", title: "Risk", minimum: 1, maximum: 5, description: "1 is safe to merge, 5 needs a second reviewer." },
      },
      required: ["verdict", "summary"],
    },
  ],
};
