import { useDrawSize } from './size.js';
import { ActivityLine } from './activity.js';
import { Box, Text } from 'ink';
import type { ReactNode } from 'react';
import type { ApprovalMode } from '../config/schema.js';
import type { TodoItem } from '../tools/types.js';
import { NAME, VERSION } from '../version.js';
import { agentColor, useTheme } from './context.js';
import { diffColor, fitTail, Markdown } from './markdown.js';
import { animationFrame, type Item, type LiveAgent, type UiSnapshot } from './store.js';
import { Mascot } from './mascot.js';
import { GLYPH, MODE_STYLE } from './theme.js';

/** The spinner's glyph now. It moves with the store's heartbeat (see UiStore.beat), not a timer of its own. */
export function useSpinner(active: boolean): string {
  return GLYPH.spinner[active ? animationFrame(110) % GLYPH.spinner.length : 0]!;
}

const fmtTokens = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1e6).toFixed(1)}M`
    : n >= 1000
      ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
      : String(n);

export interface BannerInfo {
  model: string;
  cwd: string;
  mode: ApprovalMode;
  sandbox: string;
  warnings: string[];
}

/** Key hints: the key in a brighter tone, what it does in a quieter one, groups set apart by space. */
export function Keys({ items }: { items: [key: string, what: string][] }) {
  const t = useTheme();
  return (
    <Text>
      {items.map(([k, w], i) => (
        <Text key={k}>
          {i ? '   ' : ''}
          <Text color={t.dim}>{k}</Text>
          <Text color={t.faint}> {w}</Text>
        </Text>
      ))}
    </Text>
  );
}

/**
 * The welcome panel printed at launch: a framed space with the wordmark set into its top edge, the mascot,
 * where you are, and the handful of keys worth knowing. It fills the top of the terminal instead of leaving
 * it bare, then scrolls away with the conversation.
 */
export function Banner({ info }: { info: BannerInfo }) {
  const t = useTheme();
  const { columns } = useDrawSize();
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
  const cwd = home && info.cwd.startsWith(home) ? '~' + info.cwd.slice(home.length) : info.cwd;
  // As wide as the input box below it, so the two frames line up (and never into the last column).
  const width = columns;
  const showMascot = t.name !== 'mono' && width >= 72;
  const title = ` ${NAME} `;
  const version = ` v${VERSION} `;
  // ╭─◉ NexusHarness ─────────────── v0.1.0 ─╮
  const rule = '─'.repeat(Math.max(1, width - 2 - GLYPH.mark.length - title.length - version.length - 2));
  const tips: [string, string][] = [
    ['/model', 'pick or switch the model'],
    ['/swarm duo', 'start a planner and a builder'],
    ['/resume', 'pick up an earlier session'],
    ['shift+tab', 'change how much it may do on its own'],
    ['/help', 'everything else'],
  ];
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text>
        <Text color={t.frame}>╭─</Text>
        <Text color={t.accent} bold>
          {GLYPH.mark}
        </Text>
        <Text bold>{title}</Text>
        <Text color={t.frame}>{rule}</Text>
        <Text color={t.faint}>{version}</Text>
        <Text color={t.frame}>─╮</Text>
      </Text>
      <Box
        width={width}
        borderStyle="round"
        borderTop={false}
        borderColor={t.frame}
        paddingX={3}
        paddingY={1}
        columnGap={5}
      >
        {showMascot ? (
          <Box flexDirection="column" flexShrink={0}>
            <Mascot />
          </Box>
        ) : null}
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>
          <Text wrap="truncate-end">
            <Text bold color={t.text}>
              {info.model}
            </Text>
            <Text color={t.faint}> in </Text>
            <Text color={t.dim}>{cwd}</Text>
          </Text>
          <Text>
            <Text color={t[MODE_STYLE[info.mode].color]}>{info.mode}</Text>
            <Text color={t.faint}> mode, </Text>
            <Text color={t.dim}>{info.sandbox}</Text>
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {tips.map(([k, what]) => (
              <Text key={k} wrap="truncate-end">
                <Text color={t.sky}>{k.padEnd(12)}</Text>
                <Text color={t.faint}>{what}</Text>
              </Text>
            ))}
          </Box>
        </Box>
      </Box>
      {info.warnings.map((w, i) => (
        <Box key={i} paddingLeft={1}>
          <Box width={2} flexShrink={0}>
            <Text color={t.gold}>!</Text>
          </Box>
          <Box flexShrink={1}>
            <Text color={t.gold}>{w}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  );
}

const MAX_THOUGHT_LINES = 40;

const fmtSeconds = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)}s` : '<1s');

/**
 * An agent's reasoning. Hidden (the default) it is one quiet line, so you know it happened and how long it
 * took. Shown (/thinking or ctrl+t) it is set off by a rule in the agent's colour, in a quieter italic than
 * the answer, so it reads as working notes rather than as the reply.
 */
export function ThinkingView({
  agent,
  text,
  ms,
  shown,
}: {
  agent: string;
  text: string;
  ms: number;
  shown: boolean;
}) {
  const t = useTheme();
  const c = agent === 'main' ? t.sky : agentColor(t, agent);
  const header = (
    <Text>
      <Text color={c}>{GLYPH.think}</Text>
      <Text color={t.faint}>
        {' '}
        {agent === 'main' ? '' : `${agent} `}thought{ms ? ` for ${fmtSeconds(ms)}` : ''}
      </Text>
    </Text>
  );
  if (!shown) return <Box paddingLeft={1}>{header}</Box>;
  const lines = text.split('\n');
  const extra = lines.length - MAX_THOUGHT_LINES;
  return (
    <Box marginTop={1} paddingLeft={1} flexDirection="column">
      {header}
      <Box
        marginLeft={1}
        paddingLeft={1}
        borderStyle="single"
        borderTop={false}
        borderRight={false}
        borderBottom={false}
        borderColor={c}
        flexDirection="column"
      >
        <Text color={t.dim} italic wrap="wrap">
          {lines.slice(0, MAX_THOUGHT_LINES).join('\n')}
        </Text>
        {extra > 0 ? <Text color={t.faint}>… {extra} more lines (/export saves all of it)</Text> : null}
      </Box>
    </Box>
  );
}

export function ItemView({
  item,
  banner,
  showThinking = false,
}: {
  item: Item;
  banner: BannerInfo;
  showThinking?: boolean;
}) {
  const t = useTheme();
  switch (item.kind) {
    case 'banner':
      return <Banner info={banner} />;
    case 'thinking':
      return <ThinkingView agent={item.agent} text={item.text} ms={item.ms} shown={showThinking} />;
    case 'user':
      return (
        <Box marginTop={1} paddingLeft={1}>
          <Text color={t.accent}>{GLYPH.user} </Text>
          <Text bold>{item.text}</Text>
        </Box>
      );
    case 'assistant': {
      const c = item.agent === 'main' ? t.text : agentColor(t, item.agent);
      return (
        <Box marginTop={item.cont && !item.gap ? 0 : 1} paddingLeft={1} flexDirection="column">
          {item.agent !== 'main' && !item.cont ? (
            <Text bold color={c}>
              {GLYPH.node} {item.agent}
            </Text>
          ) : null}
          <Box>
            <Box marginRight={1}>
              <Text color={item.agent === 'main' ? t.accent : c}>
                {item.agent === 'main' && !item.cont ? GLYPH.tool : ' '}
              </Text>
            </Box>
            <Box flexDirection="column" flexGrow={1}>
              <Markdown text={item.text} />
            </Box>
          </Box>
        </Box>
      );
    }
    case 'tool': {
      const color = item.status === 'ok' ? t.teal : item.status === 'denied' ? t.gold : t.red;
      const detail = item.detail ? item.detail.split('\n') : [];
      return (
        <Box flexDirection="column" paddingLeft={1}>
          <Text>
            <Text color={color}>{GLYPH.tool} </Text>
            {item.agent !== 'main' ? <Text color={agentColor(t, item.agent)}>{item.agent} </Text> : null}
            <Text bold>{item.name}</Text>
            <Text color={t.dim}> {item.description === item.name ? '' : item.description}</Text>
          </Text>
          <Text color={item.status === 'ok' ? t.dim : color}>
            {' '}
            {GLYPH.result} {item.summary}
          </Text>
          {detail.slice(0, 14).map((l, i) => (
            <Text key={i} color={item.name === 'bash' ? t.dim : diffColor(l, t)} wrap="truncate-end">
              {' '}
              {l || ' '}
            </Text>
          ))}
          {detail.length > 14 ? <Text color={t.faint}> … +{detail.length - 14} more lines</Text> : null}
        </Box>
      );
    }
    case 'notice': {
      const color = { info: t.dim, warn: t.gold, error: t.red, success: t.green }[item.level];
      const glyph = { info: '·', warn: '!', error: GLYPH.fail, success: GLYPH.ok }[item.level];
      return (
        <Box paddingLeft={1}>
          <Box width={2} flexShrink={0}>
            <Text color={color}>{glyph}</Text>
          </Box>
          <Box flexShrink={1}>
            <Text color={color}>{item.text}</Text>
          </Box>
        </Box>
      );
    }
    case 'channel': {
      const from = agentColor(t, item.from);
      return (
        <Box paddingLeft={1} marginTop={item.from === 'you' ? 1 : 0}>
          <Text>
            <Text bold color={from}>
              {item.from}
            </Text>
            {item.to ? (
              <Text color={t.faint}>
                {' '}
                → <Text color={agentColor(t, item.to)}>{item.to}</Text>
              </Text>
            ) : null}
            <Text color={t.faint}> </Text>
            {/* An automatic report repeats what the agent just wrote above; just show where it went. */}
            {item.auto ? (
              <Text color={t.faint}>report delivered</Text>
            ) : (
              <Text color={item.from === 'system' ? t.faint : t.text}>{item.text}</Text>
            )}
          </Text>
        </Box>
      );
    }
  }
}

/**
 * The last `n` lines of `text` once word-wrapped to `width`, for reasoning that streams in. Reasoning often
 * runs for paragraphs without a line break; cutting such a line to fit made it slide sideways like a ticker
 * instead of flowing. Wrapping it first lets new words land at the end of the last line, as in an editor.
 * Only the tail is wrapped, so the cost stays flat however long the reasoning gets.
 */
export function wrapTail(text: string, width: number, n: number): string[] {
  const w = Math.max(12, width);
  const cut = text.length > w * n * 3;
  const src = (cut ? text.slice(-w * n * 3) : text).replace(/\n{3,}/g, '\n\n');
  const out: string[] = [];
  src.split('\n').forEach((para, pi) => {
    if (!para.trim()) {
      if (out.length && out.at(-1) !== '') out.push('');
      return;
    }
    let line = pi === 0 && cut ? '…' : '';
    for (const word of para.trim().split(/\s+/)) {
      for (let rest = word; rest;) {
        const room = w - (line ? line.length + 1 : 0);
        if (rest.length <= room) {
          line = line ? `${line} ${rest}` : rest;
          rest = '';
        } else if (line) {
          out.push(line);
          line = '';
        } else {
          out.push(rest.slice(0, w)); // a single word wider than the column
          rest = rest.slice(w);
        }
      }
    }
    if (line) out.push(line);
  });
  while (out.at(-1) === '') out.pop();
  return out.slice(-n);
}

function tail(text: string, n: number): string[] {
  const lines = text.split('\n');
  return lines.slice(-n);
}

/**
 * The items the todo panel shows within `max` rows: everything if it fits, else a count of the finished ones,
 * then the open ones from the one in progress, and a count of the rest.
 */
export function todoRows(
  todos: TodoItem[],
  max: number,
): { items: TodoItem[]; doneHidden: number; moreHidden: number } {
  if (todos.length <= max) return { items: todos, doneHidden: 0, moreHidden: 0 };
  const open = todos.filter((x) => x.status !== 'completed');
  const doneHidden = todos.length - open.length;
  const room = Math.max(1, max - (doneHidden ? 1 : 0) - 1);
  const items = open.slice(0, room);
  return { items, doneHidden, moreHidden: open.length - items.length };
}

export function todoPanelHeight(todos: TodoItem[], max: number): number {
  if (!todos.length || todos.every((x) => x.status === 'completed')) return 0;
  const r = todoRows(todos, max);
  return 1 + r.items.length + (r.doneHidden ? 1 : 0) + (r.moreHidden ? 1 : 0);
}

export function TodoPanel({ todos, max = 8 }: { todos: TodoItem[]; max?: number }) {
  const t = useTheme();
  if (!todos.length || todos.every((x) => x.status === 'completed')) return null;
  const { items, doneHidden, moreHidden } = todoRows(todos, max);
  return (
    <Box flexDirection="column" paddingLeft={1} marginTop={1}>
      {doneHidden ? <Text color={t.faint}>☑ {doneHidden} done</Text> : null}
      {items.map((x, i) => (
        <Text
          key={i}
          color={x.status === 'completed' ? t.faint : x.status === 'in_progress' ? t.accent : t.dim}
          wrap="truncate-end"
          {...(x.status === 'completed' ? { strikethrough: true } : {})}
        >
          {x.status === 'completed' ? '☑' : x.status === 'in_progress' ? '◐' : '☐'} {x.content}
        </Text>
      ))}
      {moreHidden ? <Text color={t.faint}>☐ {moreHidden} more</Text> : null}
    </Box>
  );
}

function AgentChip({ a, spin }: { a: LiveAgent; spin: string }) {
  const t = useTheme();
  const c = agentColor(t, a.name, a.color);
  return (
    <Text>
      <Text color={c}>
        {a.running ? spin : '○'} {a.name}
      </Text>
      {a.running && a.thought && !a.text ? (
        <Text color={t.faint}> {GLYPH.think} thinking</Text>
      ) : a.running && a.lastTool ? (
        <Text color={t.faint}> {a.lastTool.slice(0, 28)}</Text>
      ) : null}
    </Text>
  );
}

/** Split view: one pane per agent, live. */
export function SwarmPanes({
  agents,
  spin,
  showThinking,
}: {
  agents: LiveAgent[];
  spin: string;
  showThinking: boolean;
}) {
  const t = useTheme();
  const { columns, rows } = useDrawSize();
  // The live area is redrawn in place, which only works while it fits on screen: anything taller scrolls
  // out of reach and every redraw leaves a copy behind. So panes sit side by side, at most a quarter of
  // the window tall, and give way to the one-line roster when there is no room for them.
  const height = Math.max(5, Math.min(9, Math.floor(rows / 4)));
  // Text width inside one pane: its share of the row, less border and padding.
  const paneWidth = Math.floor((columns - 2) / Math.max(1, agents.length)) - 4;
  if (columns < 90 || rows < 24) {
    return (
      <Box paddingLeft={1} marginTop={1} gap={2} flexWrap="wrap">
        {agents.map((a) => (
          <AgentChip key={a.name} a={a} spin={spin} />
        ))}
      </Box>
    );
  }
  return (
    <Box flexDirection="row" paddingX={1} marginTop={1}>
      {agents.map((a) => {
        const c = agentColor(t, a.name, a.color);
        const room = Math.max(1, height - 4);
        const body = a.text ? tail(a.text, room) : [];
        // While an agent reasons, its pane shows the latest of it (or just that it is thinking).
        const thinking = a.running && !a.text && !!a.thought;
        return (
          <Box
            key={a.name}
            flexDirection="column"
            flexGrow={1}
            flexBasis={0}
            borderStyle="round"
            borderColor={a.running ? c : t.faint}
            paddingX={1}
            height={height}
            overflow="hidden"
          >
            <Text bold color={c} wrap="truncate-end">
              {a.running ? spin : '○'} {a.name}
            </Text>
            <Text color={t.faint} wrap="truncate-end">
              {a.role ?? ''}
            </Text>
            {a.tools.slice(-2).map((x) => (
              <Text key={x.id} color={t.dim} wrap="truncate-end">
                ▸ {x.description}
              </Text>
            ))}
            {body.map((l, i) => (
              <Text key={i} color={t.text} wrap="truncate-end">
                {l}
              </Text>
            ))}
            {thinking ? (
              <Text color={c} wrap="truncate-end">
                {GLYPH.think} <Text color={t.faint}>thinking</Text>
              </Text>
            ) : null}
            {thinking && showThinking
              ? wrapTail(a.thought, paneWidth, Math.max(1, room - 1)).map((l, i) => (
                  <Text key={`t${i}`} color={t.dim} italic wrap="truncate-end">
                    {l || ' '}
                  </Text>
                ))
              : null}
            {!a.running && !body.length ? <Text color={t.faint}>idle</Text> : null}
          </Box>
        );
      })}
    </Box>
  );
}

/** Running tools shown at once; more are counted on one line. */
const MAX_LIVE_TOOLS = 3;

export function LiveArea({
  snap,
  todos,
  showPanes,
  dialogOpen = false,
}: {
  snap: UiSnapshot;
  todos: TodoItem[];
  showPanes: boolean;
  dialogOpen?: boolean;
}) {
  const t = useTheme();
  const running = snap.live.some((a) => a.running);
  const spin = useSpinner(running);
  const main = snap.live.find((a) => a.name === 'main');
  const { columns, rows } = useDrawSize();
  // Live reasoning: up to a fifth of the window, so the live area always fits on screen.
  const thoughtLines = Math.max(3, Math.min(8, Math.floor(rows / 5)));
  // Everything below the transcript must stay shorter than the window: a taller frame scrolls its top into the
  // terminal's history on every redraw, which shows up as repeated text. The reply gets what the rest leaves.
  const todoMax = Math.max(3, Math.min(8, Math.floor(rows / 4)));
  const tools = main?.tools ?? [];
  const shownTools = tools.slice(-MAX_LIVE_TOOLS);
  const toolRows =
    shownTools.reduce(
      (n, x) => n + 1 + Math.min(3, x.output ? x.output.trimEnd().split('\n').length : 0),
      0,
    ) + (tools.length > shownTools.length ? 1 : 0);
  const drafting = !snap.swarmActive && main?.running ? main.drafting : undefined;
  const draftTail = drafting?.tail ? drafting.tail.split('\n').slice(-3) : [];
  const chrome =
    11 + // input box and its margin, footer, the activity line and its margin, the reply's margin, slack
    toolRows +
    (drafting ? 2 + draftTail.length : 0) +
    todoPanelHeight(todos, todoMax) +
    (snap.browser.open ? 2 : 0);
  const textRows = dialogOpen ? 3 : Math.max(3, rows - chrome);
  const reply = main?.text ? fitTail(main.text, columns - 6, textRows - 1) : { text: '', hidden: 0 };

  return (
    <Box flexDirection="column">
      {snap.swarmActive ? (
        showPanes ? (
          <SwarmPanes agents={snap.live} spin={spin} showThinking={snap.showThinking} />
        ) : (
          <Box paddingLeft={1} marginTop={1} gap={2}>
            {snap.live.map((a) => (
              <AgentChip key={a.name} a={a} spin={spin} />
            ))}
          </Box>
        )
      ) : null}

      {!snap.swarmActive &&
      main?.running &&
      main.thought &&
      !main.thinkingUntil &&
      !main.text &&
      snap.showThinking ? (
        <Box marginTop={1} paddingLeft={1} flexDirection="column">
          <Text color={t.sky}>
            {GLYPH.think} <Text color={t.faint}>thinking</Text>
          </Text>
          <Box
            marginLeft={1}
            paddingLeft={1}
            borderStyle="single"
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={t.sky}
            flexDirection="column"
          >
            {wrapTail(main.thought, columns - 6, thoughtLines).map((l, i) => (
              <Text key={i} color={t.dim} italic wrap="truncate-end">
                {l || ' '}
              </Text>
            ))}
          </Box>
        </Box>
      ) : null}

      {!snap.swarmActive && main?.text ? (
        <Box marginTop={1} paddingLeft={1}>
          <Box marginRight={1}>
            <Text color={t.accent}>{GLYPH.tool}</Text>
          </Box>
          <Box flexDirection="column" flexGrow={1}>
            {reply.hidden ? (
              <Text color={t.faint}>… {reply.hidden} lines above, printed when this block is finished</Text>
            ) : null}
            <Markdown text={reply.text} />
          </Box>
        </Box>
      ) : null}

      {!snap.swarmActive
        ? shownTools.map((x) => (
            <Box key={x.id} flexDirection="column" paddingLeft={1}>
              <Text wrap="truncate-end">
                <Text color={t.accent}>{spin} </Text>
                <Text bold>{x.name}</Text>
                <Text color={t.dim}> {x.description === x.name ? '' : x.description.split('\n')[0]}</Text>
              </Text>
              {x.output
                ? tail(x.output.trimEnd(), 3).map((l, i) => (
                    <Text key={i} color={t.faint} wrap="truncate-end">
                      {' '}
                      {l}
                    </Text>
                  ))
                : null}
            </Box>
          ))
        : null}

      {drafting ? (
        // A tool call still being written: what it is for, and the end of what it writes so far.
        <Box flexDirection="column" paddingLeft={1} marginTop={1}>
          <Text wrap="truncate-end">
            <Text color={t.accent}>{GLYPH.tool} </Text>
            <Text bold>{drafting.name}</Text>
            {drafting.target ? <Text color={t.dim}> {drafting.target}</Text> : null}
            <Text color={t.faint}> · {fmtTokens(Math.round(drafting.chars / 4))} tokens so far</Text>
          </Text>
          {draftTail.map((l, i) => (
            <Text key={i} color={t.faint} wrap="truncate-end">
              {'   '}
              {l || ' '}
            </Text>
          ))}
        </Box>
      ) : null}

      {!snap.swarmActive && tools.length > shownTools.length ? (
        <Text color={t.faint}>
          {'  '}+{tools.length - shownTools.length} more running
        </Text>
      ) : null}

      <TodoPanel todos={todos} max={todoMax} />

      {snap.browser.open ? (
        <Box paddingLeft={1} marginTop={1}>
          <Text color={snap.browser.holder === 'user' ? t.gold : t.blue}>
            ◉ browser{snap.browser.holder === 'user' ? ' (you have control)' : ''}
          </Text>
          <Text color={t.faint}>
            {' '}
            {snap.browser.url ? snap.browser.url.slice(0, 60) : ''}
            {snap.browser.lastAction ? ` · ${snap.browser.lastAction}` : ''}
          </Text>
        </Box>
      ) : null}

      {running || snap.compacting || snap.status ? (
        <Box paddingLeft={1} marginTop={1}>
          <ActivityLine snap={snap} />
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * How many messages the swarm's agents have sent each other since you last spoke, against the limit. It turns
 * amber near the limit and red when the team is paused waiting for you.
 */
function BudgetCounter({ used, limit }: { used: number; limit: number }) {
  const t = useTheme();
  const color = !limit ? t.dim : used >= limit ? t.red : used >= limit * 0.8 ? t.gold : t.dim;
  return (
    <Text>
      messages{' '}
      <Text color={color}>
        {used}/{limit || '∞'}
      </Text>
    </Text>
  );
}

/** One item in the footer: its width when shown, and how readily it gives way when the line is too narrow. */
interface FooterPart {
  node: ReactNode;
  width: number;
  /** Higher gives way first; 0 never does. */
  drop: number;
}

/** Drop the parts most willing to give way until both sides fit on one line of `columns`. */
export function fitFooter<T extends { width: number; drop: number }>(
  left: T[],
  right: T[],
  columns: number,
): [T[], T[]] {
  const gap = 3;
  const width = (ps: T[]) => ps.reduce((n, p) => n + p.width, 0) + Math.max(0, ps.length - 1) * gap;
  let l = [...left];
  let r = [...right];
  const room = columns - 4 - 2; // padding, and at least a little space between the two sides
  while (width(l) + width(r) > room) {
    const all = [...l, ...r].filter((p) => p.drop > 0);
    if (!all.length) break;
    const worst = all.reduce((a, b) => (b.drop > a.drop ? b : a));
    l = l.filter((p) => p !== worst);
    r = r.filter((p) => p !== worst);
  }
  return [l, r];
}

const joined = (parts: FooterPart[]) =>
  parts.map((p, i) => (
    <Text key={i}>
      {i ? '   ' : ''}
      {p.node}
    </Text>
  ));

export function Footer({
  mode,
  sandbox,
  snap,
  contextWindow,
  swarmCount,
  queued,
  effort,
  reasoning,
  sentry,
  learning,
  computer,
}: {
  /** Computer use is on: the agent can work the mouse and keyboard. */
  computer?: boolean;
  mode: ApprovalMode;
  sandbox: string;
  snap: UiSnapshot;
  contextWindow: number;
  swarmCount: number;
  queued: number;
  /** The reasoning effort set with /effort; nothing is shown for the model's default. */
  effort?: string | undefined;
  /** The reasoning mode; nothing is shown for the default ("adaptive"). */
  reasoning?: string | undefined;
  /** Sentry mode is on: how many findings are open. */
  sentry?: number | undefined;
  /** Learning from tool calls is on. */
  learning?: boolean | undefined;
}) {
  const t = useTheme();
  const { columns } = useDrawSize();
  const m = MODE_STYLE[mode];
  const pct = Math.min(99, Math.round((snap.contextTokens / contextWindow) * 100));
  const sb = sandbox.split(':')[0]!;
  const tokens = `↑${fmtTokens(snap.tokens.input)} ↓${fmtTokens(snap.tokens.output)}`;
  const part = (text: string, drop: number, node: ReactNode = text): FooterPart => ({
    node,
    width: text.length,
    drop,
  });

  /** The goal badge: what state it is in and how much of its turn budget is used; its words give way first. */
  function goalParts(g: UiSnapshot['goal']): FooterPart[] {
    if (!g) return [];
    const label = g.checking
      ? `${GLYPH.goal} goal checking…`
      : {
          active: `${GLYPH.goal} goal ${g.maxTurns ? `${g.turns}/${g.maxTurns}` : `turn ${g.turns}`}`,
          paused: `${GLYPH.goal} goal paused`,
          met: `${GLYPH.goal} goal met`,
          impossible: `${GLYPH.goal} goal stopped`,
        }[g.status];
    const color = { active: t.accent, paused: t.gold, met: t.green, impossible: t.red }[g.status];
    const words = g.condition.length > 32 ? `${g.condition.slice(0, 31)}…` : g.condition;
    return [
      part(
        label,
        1,
        <Text color={color} bold={g.status === 'active'}>
          {label}
        </Text>,
      ),
      // Once it is met or stopped the badge is enough; while it runs, what it is working toward is worth the room.
      ...(g.status === 'active' || g.status === 'paused'
        ? [part(words, 8, <Text color={t.dim}>{words}</Text>)]
        : []),
    ];
  }

  const left: FooterPart[] = [
    part(
      `⏵⏵ ${m.label}`,
      0,
      <Text color={t[m.color]} bold>
        ⏵⏵ {m.label}
      </Text>,
    ),
    part('shift+tab', 9, <Text color={t.faint}>shift+tab</Text>),
    ...goalParts(snap.goal),
    part(`sandbox ${sb}`, 6, <Text color={t.dim}>sandbox {sb}</Text>),
    ...(effort ? [part(`effort ${effort}`, 5, <Text color={t.sky}>effort {effort}</Text>)] : []),
    ...(reasoning && reasoning !== 'adaptive'
      ? [part(`reasoning ${reasoning}`, 5, <Text color={t.sky}>reasoning {reasoning}</Text>)]
      : []),
    ...(learning ? [part('learning', 4, <Text color={t.sky}>learning</Text>)] : []),
    ...(swarmCount ? [part(`swarm ×${swarmCount}`, 3, <Text color={t.rose}>swarm ×{swarmCount}</Text>)] : []),
    ...(sentry !== undefined
      ? [
          part(
            sentry ? `sentry ${sentry} open` : 'sentry',
            3,
            <Text color={sentry ? t.gold : t.green} bold>
              {sentry ? `sentry ${sentry} open` : 'sentry'}
            </Text>,
          ),
        ]
      : []),
    ...(snap.browser.open ? [part('browser', 4, <Text color={t.blue}>browser</Text>)] : []),
    // It drives the real desktop, so it stays in view (it gives way only after the mode itself).
    ...(computer
      ? [
          part(
            'computer',
            1,
            <Text color={t.rose} bold>
              computer
            </Text>,
          ),
        ]
      : []),
    ...(queued ? [part(`${queued} queued`, 1, <Text color={t.gold}>{queued} queued</Text>)] : []),
    ...(snap.showThinking
      ? [part(`${GLYPH.think} thinking shown`, 8, <Text color={t.sky}>{GLYPH.think} thinking shown</Text>)]
      : []),
  ];
  const speed = snap.speed;
  const right: FooterPart[] = [
    ...(snap.swarmBudget
      ? [
          part(
            `messages ${snap.swarmBudget.used}/${snap.swarmBudget.limit || '∞'}`,
            2,
            <BudgetCounter used={snap.swarmBudget.used} limit={snap.swarmBudget.limit} />,
          ),
        ]
      : []),
    ...(speed
      ? [
          part(
            `${speed.tokensPerSecond} tok/s`,
            2, // the speed outlasts the settings labels: it is the one thing here that changes as you watch
            <Text color={t.faint}>
              <Text color={speed.live ? t.accent : t.dim}>{speed.tokensPerSecond}</Text> tok/s
            </Text>,
          ),
        ]
      : []),
    part(
      `context ${pct}%`,
      0,
      <Text color={t.faint}>
        context <Text color={pct >= 80 ? t.red : pct >= 60 ? t.gold : t.dim}>{pct}%</Text>
      </Text>,
    ),
    part(tokens, 7, <Text color={t.faint}>{tokens}</Text>),
  ];
  const [l, r] = fitFooter(left, right, columns);
  return (
    <Box justifyContent="space-between" paddingX={2}>
      <Text wrap="truncate-end">{joined(l)}</Text>
      <Text wrap="truncate-end">{joined(r)}</Text>
    </Box>
  );
}
