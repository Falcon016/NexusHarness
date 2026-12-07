import { useDrawSize } from './size.js';
import { Box, Static, useApp, useStdout } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ApprovalRequest, ApprovalResponse } from '../agent/agent.js';
import type { ApprovalMode } from '../config/schema.js';
import type { Runtime } from '../runtime.js';
import type { Question, TodoItem } from '../tools/types.js';
import { BUILTINS, type CmdCtx, type Overlay } from './commands.js';
import { ThemeContext } from './context.js';
import { ApprovalDialog, QuestionDialog, SelectList, type AskOptions } from './dialogs.js';
import { Input } from './Input.js';
import type { UiStore } from './store.js';
import type { Theme } from './theme.js';
import { Footer, ItemView, LiveArea, type BannerInfo } from './views.js';

/** Shift+Tab's cycle. Bypass is left out, so it is never one keypress away; from bypass, Shift+Tab goes to ask. */
const MODE_ORDER: ApprovalMode[] = ['ask', 'edits', 'auto', 'plan'];
/** How many transcript entries are printed again when the screen is redrawn. */
const REPRINT_KEEP = 250;

interface Props {
  runtime: Runtime;
  store: UiStore;
  theme: Theme;
  initialPrompt?: string;
}

// A fresh dialog for each question, so text typed for one never carries over to the next.
const questionIds = new WeakMap<object, number>();
let nextQuestionId = 0;
function questionKey(q: object): number {
  let id = questionIds.get(q);
  if (id === undefined) questionIds.set(q, (id = ++nextQuestionId));
  return id;
}

export function App({ runtime, store, theme, initialPrompt }: Props) {
  const { exit } = useApp();
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);

  const [mode, setMode] = useState<ApprovalMode>(runtime.policy.mode);
  const [sandbox, setSandbox] = useState(runtime.sandbox.describe());
  const [effort, setEffort] = useState(runtime.config.reasoningEffort);
  const [todos, setTodos] = useState<TodoItem[]>(runtime.todos);
  const [approval, setApproval] = useState<{
    req: ApprovalRequest;
    resolve(r: ApprovalResponse): void;
  } | null>(null);
  const [question, setQuestion] = useState<{
    agent: string;
    q: Question;
    opts?: AskOptions;
    resolve(a: string): void;
  } | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [showPanes, setShowPanes] = useState(true);
  const [history, setHistory] = useState<string[]>([]);
  const [, force] = useState(0);
  const exitArmed = useRef(0);
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  // Bumped after a resize to print the whole transcript again (see below).
  const [staticKey, setStaticKey] = useState(0);

  // Print the whole transcript again from a clean screen (after a resize, or when reasoning is shown or hidden).
  const reprint = useCallback(() => {
    if (stdout?.isTTY) stdout.write('\x1b[2J\x1b[3J\x1b[H');
    setStaticKey((k) => k + 1);
  }, [stdout]);

  const toggleThinking = useCallback(
    (on?: boolean) => {
      const next = on ?? !store.getSnapshot().showThinking;
      store.setShowThinking(next);
      reprint(); // transcript lines are printed once; redraw them in the new form
      store.notice(next ? 'Showing thinking. ctrl+t hides it.' : 'Thinking hidden. ctrl+t shows it.');
    },
    [store, reprint],
  );

  const toggleThinkingKey = useCallback(() => toggleThinking(), [toggleThinking]);

  // Terminals reflow their contents when the window changes size (windowed to fullscreen, a split pane
  // dragged), so what Ink believes is on screen no longer matches what is there. Redrawing in place then
  // leaves stale copies of the live area behind. Once the resizing settles, start from a clean screen and
  // print everything again at the new width.
  useEffect(() => {
    if (!stdout?.isTTY) return;
    let size = `${stdout.columns}x${stdout.rows}`;
    let timer: NodeJS.Timeout | undefined;
    const onResize = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const now = `${stdout.columns}x${stdout.rows}`;
        if (now === size) return;
        size = now;
        reprint();
      }, 150);
    };
    stdout.on('resize', onResize);
    return () => {
      clearTimeout(timer);
      stdout.off('resize', onResize);
    };
  }, [stdout, reprint]);

  const banner = useMemo<BannerInfo>(
    () => ({
      model: runtime.modelSpec ?? 'no model selected — /model',
      cwd: runtime.cwd,
      mode: runtime.policy.mode,
      sandbox: `sandbox ${runtime.sandbox.mode}`,
      warnings: runtime.warnings,
    }),
    [runtime],
  );

  // Runtime → UI wiring (once).
  useEffect(() => {
    runtime.events.on('mode', setMode);
    runtime.events.on('sandbox', setSandbox);
    runtime.events.on('effort', setEffort);
    runtime.events.on('reasoning', () => force((n) => n + 1));
    runtime.events.on('learning', () => force((n) => n + 1));
    runtime.events.on('todos', setTodos);
    runtime.events.on('model', () => force((n) => n + 1));
    runtime.events.on('sentry', (a) => {
      store.notice(
        a.text,
        a.level === 'critical' || a.level === 'high' ? 'error' : a.level === 'medium' ? 'warn' : 'info',
      );
      force((n) => n + 1);
    });
    runtime.broker.approvalHandler = (req, signal) =>
      new Promise<ApprovalResponse>((resolve) => {
        const done = (r: ApprovalResponse) => {
          setApproval(null);
          resolve(r);
        };
        signal.addEventListener('abort', () => done({ allow: false }), { once: true });
        setApproval({ req, resolve: done });
      });
    runtime.broker.questionHandler = (agent, q) =>
      new Promise<string>((resolve) => {
        setQuestion({
          agent,
          q,
          resolve: (a) => {
            setQuestion(null);
            resolve(a);
          },
        });
      });
    if (runtime.config.showThinking) store.setShowThinking(true);
    store.onClear = () => {
      if (stdout?.isTTY) stdout.write('\x1b[2J\x1b[3J\x1b[H');
    };
    store.attachAgent(runtime.agent, 'main');
    if (runtime.browser) store.attachBrowser(runtime.browser.events);
    // /browser on: a browser created after start-up.
    runtime.events.on('browser', (b) => {
      if (b) store.attachBrowser(b.events);
    });
    if (runtime.swarm) store.attachSwarm(runtime.swarm);
    return () => {
      runtime.broker.approvalHandler = undefined;
      runtime.broker.questionHandler = undefined;
      store.onClear = undefined;
      store.dispose();
    };
  }, [runtime, store, stdout]);

  const quit = useCallback(() => {
    void runtime.dispose().finally(() => exit());
  }, [runtime, exit]);

  const prompt = useCallback(
    (text: string) => {
      if (runtime.swarm) {
        // The channel feed already shows the user's message, so there is no separate local echo.
        const m = /^@([a-z][a-z0-9_-]*)\s+([\s\S]*)$/i.exec(text);
        runtime.swarm.say(m ? m[2]! : text, m?.[1]?.toLowerCase());
        return;
      }
      store.user(text);
      if (runtime.agent.isRunning) runtime.agent.steer(text);
      else void runtime.agent.run(text);
    },
    [runtime, store],
  );

  const cmdCtx = useMemo<CmdCtx>(
    () => ({
      runtime,
      store,
      prompt,
      overlay: setOverlay,
      exit: quit,
      togglePanes: () => setShowPanes((s) => !s),
      setThinking: (on?: boolean) => toggleThinking(on),
      ask: (question: string, opts?: AskOptions) =>
        new Promise<string | undefined>((resolve) =>
          setQuestion({
            agent: 'main',
            q: { question },
            ...(opts ? { opts } : {}),
            resolve: (a) => {
              setQuestion(null);
              resolve(a === '(skipped)' || a === '(no answer)' ? undefined : a);
            },
          }),
        ),
      refresh: () => force((n) => n + 1),
    }),
    [runtime, store, prompt, quit, toggleThinking],
  );

  // One entry per name: a prompt template named like a built-in command is shadowed by it (the built-in runs).
  const allCommands = useMemo(() => {
    const seen = new Set<string>();
    return [...BUILTINS, ...runtime.commands]
      .filter((c) => !seen.has(c.name) && !!seen.add(c.name))
      .map((c) => ({ name: c.name, description: c.description }));
  }, [runtime]);

  const submit = useCallback(
    (text: string) => {
      setHistory((h) => (h.at(-1) === text ? h : [...h, text]));
      if (text.startsWith('/')) {
        const [name = '', ...rest] = text.slice(1).split(/\s+/);
        const args = rest.join(' ');
        const builtin = BUILTINS.find((c) => c.name === name);
        const custom = runtime.commands.find((c) => c.name === name);
        const run = builtin
          ? builtin.run(args, cmdCtx)
          : custom
            ? custom.run(args, { cwd: runtime.cwd, prompt, notify: (m) => store.notice(m) })
            : undefined;
        if (!builtin && !custom) store.notice(`Unknown command /${name}. Try /help.`, 'warn');
        else
          void Promise.resolve(run).catch((e: Error) =>
            store.notice(`/${name} failed: ${e.message}`, 'error'),
          );
        return;
      }
      prompt(text);
    },
    [runtime, cmdCtx, prompt, store],
  );

  const interrupt = useCallback(
    (kind: 'esc' | 'ctrl-c') => {
      const busy =
        runtime.agent.isRunning ||
        runtime.agent.checkingGoal ||
        !!runtime.swarm?.roster().some((t) => t.running);
      if (busy) {
        runtime.agent.abort();
        runtime.swarm?.abortAll();
        exitArmed.current = 0;
        return;
      }
      if (kind === 'ctrl-c') {
        const now = Date.now();
        if (now - exitArmed.current < 2000) return quit();
        exitArmed.current = now;
        store.notice('Press Ctrl+C again to exit.');
      }
    },
    [runtime, store, quit],
  );

  const cycleMode = useCallback(() => {
    // indexOf is -1 for bypass, so the next one is ask.
    const next = MODE_ORDER[(MODE_ORDER.indexOf(runtime.policy.mode) + 1) % MODE_ORDER.length]!;
    runtime.setApprovalMode(next);
  }, [runtime]);

  // One-shot prompt from the command line.
  const started = useRef(false);
  useEffect(() => {
    if (initialPrompt && !started.current) {
      started.current = true;
      prompt(initialPrompt);
    }
  }, [initialPrompt, prompt]);

  // No default model is chosen for you: open the picker on first run.
  const asked = useRef(false);
  useEffect(() => {
    if (!runtime.modelSpec && !asked.current) {
      asked.current = true;
      submit('/model');
    }
  }, [runtime, submit]);

  // The transcript is printed once and left to the terminal. When it has to be printed again (a resize, thinking
  // shown or hidden, /resume), only the newest part is: thousands of entries take seconds to print and freeze
  // the UI meanwhile. Which part is fixed when the redraw starts; later entries are added below as usual.
  const staticId = `${staticKey}:${snap.epoch}`;
  // Recomputed only when a new redraw starts (staticId), not as entries are added.
  const from = useMemo(() => Math.max(0, snap.items.length - REPRINT_KEEP), [staticId]);
  const items = useMemo(
    () => [
      { id: 0, kind: 'banner' as const },
      ...(from
        ? [
            {
              id: -1,
              kind: 'notice' as const,
              level: 'info' as const,
              text: `${from} earlier ${from === 1 ? 'entry is' : 'entries are'} not shown again. /export saves the whole conversation.`,
            },
          ]
        : []),
      ...(from ? snap.items.slice(from) : snap.items),
    ],
    [snap.items, from],
  );
  const dialogOpen = !!(approval || question || overlay);
  const busy = snap.live.some((a) => a.running);
  const { columns, rows } = useDrawSize();
  // Everything under the transcript is redrawn on each frame, and a frame as tall as the window scrolls its top
  // lines into the terminal's history on every redraw: that is what repeated text in scrollback is. The parts
  // below estimate their own heights, but wrapped lines, markdown and dialogs can still add up; this cap makes
  // it impossible. Taller content is clipped from the top, so the input, footer and newest lines stay visible.
  const frameRows = Math.max(8, rows - 2);

  return (
    <ThemeContext.Provider value={theme}>
      {/* Both parts are drawn one column narrower than the window: see useDrawSize. */}
      <Static key={staticId} items={items}>
        {(item) => (
          <Box key={item.id} width={columns} flexDirection="column">
            <ItemView item={item} banner={banner} showThinking={snap.showThinking} />
          </Box>
        )}
      </Static>
      <Box
        flexDirection="column"
        width={columns}
        maxHeight={frameRows}
        overflowY="hidden"
        justifyContent="flex-end"
      >
        {/* Panes give way to a one-line roster while a dialog needs the room. */}
        <Box flexDirection="column" flexShrink={0}>
          <LiveArea snap={snap} todos={todos} showPanes={showPanes && !dialogOpen} dialogOpen={dialogOpen} />
        </Box>
        <Box flexDirection="column" marginTop={1} flexShrink={0}>
          {approval ? (
            <ApprovalDialog
              req={approval.req}
              pending={runtime.broker.pending}
              onResolve={approval.resolve}
              maxRows={frameRows - 6} // under it: a gap, the input box (3) and the footer
            />
          ) : question ? (
            <QuestionDialog
              key={questionKey(question)}
              agent={question.agent}
              question={question.q.question}
              {...(question.q.options ? { options: question.q.options } : {})}
              onAnswer={question.resolve}
              {...(question.opts ? { input: question.opts } : {})}
            />
          ) : overlay ? (
            <SelectList
              title={overlay.title}
              items={overlay.items}
              {...(overlay.initial !== undefined ? { initial: overlay.initial } : {})}
              onSelect={(v) => {
                setOverlay(null);
                overlay.onSelect(v as never);
              }}
              onCancel={() => {
                setOverlay(null);
                overlay.onCancel?.();
              }}
            />
          ) : null}
          <Input
            isActive={!dialogOpen}
            busy={busy}
            commands={allCommands}
            history={history}
            onSubmit={submit}
            onCycleMode={cycleMode}
            onToggleThinking={toggleThinkingKey}
            onInterrupt={interrupt}
            placeholder={
              runtime.swarm
                ? `Message the team (lead: ${runtime.swarm.names[0]}), or @name to address one agent`
                : busy
                  ? 'Type to steer the agent…'
                  : 'Ask anything, or type / for commands'
            }
          />
          <Footer
            mode={mode}
            effort={effort}
            reasoning={runtime.config.reasoning.mode}
            learning={runtime.config.learning.enabled}
            sandbox={sandbox}
            snap={snap}
            contextWindow={runtime.agent.model.contextWindow}
            swarmCount={runtime.swarm?.names.length ?? 0}
            sentry={runtime.sentry?.on ? runtime.sentry.status().open.length : undefined}
            queued={snap.queued}
          />
        </Box>
      </Box>
    </ThemeContext.Provider>
  );
}
