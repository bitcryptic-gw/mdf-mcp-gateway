export type ToolTextResult = {
  content: Array<{ type: "text"; text: string }>;
};

export function textResult(...parts: string[]): ToolTextResult {
  return { content: parts.map((text) => ({ type: "text", text })) };
}
