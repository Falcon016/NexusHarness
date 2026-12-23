import { z } from 'zod';
import type { ToolSpec } from '../llm/types.js';
import type { AnyTool, Tool, ToolContext, ToolResult } from './types.js';
import { globMatch } from '../util/glob.js';

/** Extra words some models add to any call, about the call: they change nothing, so they are not worth an error. */
const COMMENTARY = new Set(['description', 'explanation', 'reason', 'reasoning', 'thought', 'purpose']);

export class ToolRegistry {
  private tools = new Map<string, AnyTool>();

  get size(): number {
    return this.tools.size;
  }

  register<S extends z.ZodType>(tool: Tool<S> | AnyTool): this {
    this.tools.set(tool.name, tool as AnyTool);
    return this;
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): AnyTool | undefined {
    return this.tools.get(name);
  }

  all(): AnyTool[] {
    return [...this.tools.values()];
  }

  /** A view of the registry limited to tools matching any of the given globs. */
  subset(globs: string[] | undefined): ToolRegistry {
    if (!globs) return this;
    const out = new ToolRegistry();
    for (const t of this.tools.values()) if (globs.some((g) => globMatch(g, t.name))) out.register(t);
    return out;
  }

  specs(): ToolSpec[] {
    return this.all().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.jsonSchema ?? toJsonSchema(t.schema),
    }));
  }

  /**
   * Validate raw model input. Returns parsed input or an error string suitable for the model: what is wrong, then
   * the parameters the tool takes. A parameter it does not have is an error too: dropped in silence, `read` with
   * start_line instead of offset would answer with the wrong lines. Only file edits go ahead without it (and say
   * so, in `note`), as sending those again means writing the whole text again.
   */
  parse(
    name: string,
    raw: unknown,
  ): { ok: true; input: unknown; note?: string } | { ok: false; error: string } {
    const tool = this.tools.get(name);
    if (!tool)
      return { ok: false, error: `Unknown tool "${name}". Available: ${[...this.tools.keys()].join(', ')}` };
    const r = tool.schema.safeParse(raw);
    const { params, properties } = this.parameters(tool);
    const extra =
      tool.jsonSchema || !properties || !raw || typeof raw !== 'object'
        ? []
        : Object.keys(raw).filter((k) => !(k in properties) && !COMMENTARY.has(k));
    const unknown = extra.map((k) => `there is no parameter "${k}"`).join('; ');
    if (r.success) {
      if (!extra.length) return { ok: true, input: r.data };
      if (tool.risk === 'edit') return { ok: true, input: r.data, note: `(Ignored: ${unknown}.)` };
      return { ok: false, error: `Invalid input for ${name}: ${unknown}\n${params}` };
    }
    const issues = r.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return {
      ok: false,
      error: `Invalid input for ${name}: ${issues}${unknown ? `; ${unknown}` : ''}${params ? `\n${params}` : ''}`,
    };
  }

  /** A tool's parameters in a line, for an error: "Parameters: path (string), offset (integer, optional)". */
  private parameters(tool: AnyTool): { params: string; properties?: Record<string, unknown> } {
    const s = (tool.jsonSchema ?? toJsonSchema(tool.schema)) as {
      properties?: Record<string, { type?: unknown; enum?: unknown[] }>;
      required?: string[];
    };
    if (!s.properties) return { params: '' };
    const list = Object.entries(s.properties).map(([k, v]) => {
      const type = v.enum ? v.enum.join('|') : typeof v.type === 'string' ? v.type : 'value';
      return `${k} (${type}${s.required?.includes(k) ? '' : ', optional'})`;
    });
    return { params: `Parameters: ${list.join(', ') || 'none'}`, properties: s.properties };
  }

  async run(name: string, input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return { content: `Unknown tool "${name}"`, isError: true };
    try {
      return await tool.execute(input as never, ctx);
    } catch (e) {
      if (ctx.signal.aborted) return { content: 'Interrupted by user.', isError: true };
      return { content: `${name} failed: ${(e as Error).message}`, isError: true };
    }
  }
}

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}
