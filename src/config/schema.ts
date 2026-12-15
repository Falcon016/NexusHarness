import { z } from 'zod';

/**
 * How much the agent asks before it acts. `bypass` never asks: only the hard blocklist and your deny rules stop a
 * call (docs/security.md).
 */
export const approvalModeSchema = z.enum(['ask', 'edits', 'auto', 'plan', 'bypass']);
export type ApprovalMode = z.infer<typeof approvalModeSchema>;

export const sandboxModeSchema = z.enum(['off', 'guard', 'container']);
export type SandboxMode = z.infer<typeof sandboxModeSchema>;

export const providerSchema = z.object({
  type: z.enum(['anthropic', 'openai']),
  baseUrl: z.string().url().optional(),
  /** Name of the environment variable holding the key. The key itself never lives in config. */
  apiKeyEnv: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Optional context window hint for models served by this provider. */
  contextWindow: z.number().int().positive().optional(),
});
export type ProviderConfig = z.infer<typeof providerSchema>;

export const ruleSchema = z.object({
  /** Tool name glob, e.g. `bash`, `browser_*`, `mcp__github__*`. */
  tool: z.string(),
  /** Optional glob against the tool's primary argument (command, path or URL). */
  match: z.string().optional(),
  action: z.enum(['allow', 'ask', 'deny']),
});
export type Rule = z.infer<typeof ruleSchema>;

export const mcpServerSchema = z.union([
  z.object({
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
  }),
  z.object({ url: z.string().url(), headers: z.record(z.string(), z.string()).optional() }),
]);
export type McpServerConfig = z.infer<typeof mcpServerSchema>;

export const swarmAgentSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/),
  role: z.string(),
  model: z.string().optional(),
  /** Restrict this agent to a subset of tool names/globs. */
  tools: z.array(z.string()).optional(),
  color: z.string().optional(),
});
export type SwarmAgentConfig = z.infer<typeof swarmAgentSchema>;

export const meshTierSchema = z.enum(['fast', 'standard', 'strong']);
export type MeshTier = z.infer<typeof meshTierSchema>;

export const meshNodeSchema = z.object({
  /** Providers (model servers) running on this machine. */
  providers: z.array(z.string()).default([]),
  /** Its `nexus node` service, for VRAM, RAM and CPU load: `http://host:7878`. The key is kept with your keys. */
  agent: z.string().url().optional(),
  /**
   * Whether this machine may be sent your conversation and code. False keeps it to tasks the main agent marks
   * as not sensitive. Tools always run on your own machine; only model requests go to a node.
   */
  sensitive: z.boolean().default(true),
});
export type MeshNodeConfig = z.infer<typeof meshNodeSchema>;

export const configSchema = z.object({
  /** `<provider>/<model>`. Deliberately has no default: you pick one with `--model` or `/model`. */
  model: z.string().optional(),
  /** Model used for compaction summaries. Defaults to `model` (avoids swapping models on single-GPU servers). */
  smallModel: z.string().optional(),
  /** Override the detected context window (tokens) per `<provider>/<model>`. */
  contextWindows: z.record(z.string(), z.number().int().min(1024)).default({}),
  /** Output tokens per model call. 0 (the default) = all the room left in the context window after the prompt. */
  maxTokens: z.number().int().min(0).default(0),
  thinkingBudget: z.number().int().min(0).default(0),
  /**
   * How much reasoning models think, step by step (docs/reasoning.md). "always": every step, as the model likes
   * (a budget applies only when /effort is set); "adaptive": the steps that need it (planning, after an error,
   * when stuck) get a large budget, routine steps a small one; "never": no reasoning. A step that runs past its
   * budget is wrapped up: the model is given where its reasoning got to and asked to act on it.
   */
  reasoning: z
    .object({
      /**
       * 'adaptive' by default: a reasoning budget on every step, large where thought pays (planning, an error, a
       * loop) and small on routine steps. At 20 tokens a second, 1,024 tokens of reasoning on each routine step
       * is most of a minute, every step; that, more than anything, is where a long task's hour went.
       */
      mode: z.enum(['always', 'adaptive', 'never']).default('adaptive'),
      /** Reasoning tokens for a routine step (after successful tool calls). 0: none; -1: no limit. */
      routineBudget: z.number().int().min(-1).default(512),
      /** Reasoning tokens for a step that needs thought (planning, after an error, when stuck). -1: no limit. */
      keyBudget: z.number().int().min(-1).default(4096),
    })
    .default({ mode: 'adaptive', routineBudget: 512, keyBudget: 4096 }),
  /**
   * Sampling per model, by `<provider>/<model>` pattern (`*` matches anything), as the model card recommends.
   * Sent with every request; top_k, min_p and repeat_penalty only to local servers.
   */
  sampling: z
    .record(
      z.string(),
      z.object({
        temperature: z.number().min(0).max(2).optional(),
        top_p: z.number().min(0).max(1).optional(),
        top_k: z.number().int().min(0).optional(),
        min_p: z.number().min(0).max(1).optional(),
        presence_penalty: z.number().min(-2).max(2).optional(),
        repeat_penalty: z.number().min(0).max(2).optional(),
      }),
    )
    .default({}),
  /** How hard reasoning models think: `/effort`. Unset = the model's own default (nothing is sent). */
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
  providers: z.record(z.string(), providerSchema).default({}),

  approval: z
    .object({
      mode: approvalModeSchema.default('ask'),
      rules: z.array(ruleSchema).default([]),
    })
    .default({ mode: 'ask', rules: [] }),

  sandbox: z
    .object({
      mode: sandboxModeSchema.default('guard'),
      /** Extra directories the agent may read/write besides the workspace. */
      allowPaths: z.array(z.string()).default([]),
      /** Paths never readable or writable, even inside the workspace. */
      denyPaths: z.array(z.string()).default(['.env', '.env.*', '**/.ssh/**', '**/*.pem', '**/id_rsa*']),
      container: z
        .object({
          runtime: z.enum(['docker', 'podman']).default('docker'),
          image: z.string().default('node:22-bookworm-slim'),
          network: z.boolean().default(false),
          memory: z.string().default('2g'),
          cpus: z.string().default('2'),
        })
        .default({
          runtime: 'docker',
          image: 'node:22-bookworm-slim',
          network: false,
          memory: '2g',
          cpus: '2',
        }),
    })
    .default({
      mode: 'guard',
      allowPaths: [],
      denyPaths: ['.env', '.env.*', '**/.ssh/**', '**/*.pem', '**/id_rsa*'],
      container: {
        runtime: 'docker',
        image: 'node:22-bookworm-slim',
        network: false,
        memory: '2g',
        cpus: '2',
      },
    }),

  /**
   * `nexus telegram`: talk to the agent from Telegram. Only read from the user config, never from a project's.
   * The bot token is a secret: it lives in auth.json (`nexus setup`) or $NEXUS_TELEGRAM_TOKEN.
   */
  telegram: z
    .object({
      /** Telegram user ids allowed to use the bot. Nobody else gets an answer. */
      allowedUsers: z.array(z.number().int().positive()).default([]),
      /** The folder the bot's agent works in (default: the folder `nexus telegram` is started from). */
      cwd: z.string().optional(),
    })
    .default({ allowedUsers: [] }),

  /**
   * Computer use: the agent sees the screen and works the mouse and keyboard of the real desktop
   * (docs/computer-use.md). Off by default; /computer on turns it on. Every action follows the approval mode.
   */
  computer: z
    .object({
      enabled: z.boolean().default(false),
      /** Which desktop: worked out from the system by default (WSL drives the Windows desktop). */
      target: z.enum(['auto', 'x11', 'wayland', 'windows', 'macos']).default('auto'),
      /** The longer side of a screenshot as the model sees it. Smaller is cheaper; text gets hard to read below ~1000. */
      maxSide: z.number().int().min(320).max(4096).default(1280),
      /** Send a screenshot after each action, so the model sees what happened. */
      screenshotAfter: z.boolean().default(true),
      /** How long to let the screen settle after an action before that screenshot, in milliseconds. */
      settleMs: z.number().int().min(0).max(5000).default(400),
      /** Refuse actions while you hold the mouse pointer in the top-left corner of the screen (your stop signal). */
      failsafe: z.boolean().default(true),
    })
    .default({
      enabled: false,
      target: 'auto',
      maxSide: 1280,
      screenshotAfter: true,
      settleMs: 400,
      failsafe: true,
    }),
  browser: z
    .object({
      enabled: z.boolean().default(true),
      /** `chrome`, `msedge` or `chromium`. Chrome/Edge use the browser already installed on the machine. */
      channel: z.enum(['chrome', 'msedge', 'chromium']).default('chrome'),
      headless: z.boolean().default(false),
      /**
       * When no Chrome, Edge or Chromium can be found, download a headless browser of NexusHarness's own (about
       * 100 MB, once) so the agent can still open pages and take screenshots to check its work.
       */
      autoInstall: z.boolean().default(true),
      /** Navigation allow-list (host globs). Empty means any host, subject to approval rules. */
      allowedHosts: z.array(z.string()).default([]),
      blockedHosts: z.array(z.string()).default([]),
      /**
       * Playtests run side by side, each in a headless browser of its own: how many at once. 0 picks by the
       * machine's cores (1 up to 3 cores, 2 up to 7, 3 from 8). See docs/game-testing.md.
       */
      playtestWorkers: z.number().int().min(0).max(8).default(0),
    })
    .default({
      enabled: true,
      channel: 'chrome',
      headless: false,
      autoInstall: true,
      allowedHosts: [],
      blockedHosts: [],
      playtestWorkers: 0,
    }),

  /**
   * Several machines serving models, used as one: parallel tasks placed on the best free node, small fast models
   * for easy work and strong ones for hard work, a stronger model when one gets stuck, and another node when
   * one goes down. See docs/mesh.md.
   */
  mesh: z
    .object({
      enabled: z.boolean().default(false),
      /** Machines by name. Empty: every configured provider counts as its own node. */
      nodes: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/), meshNodeSchema).default({}),
      /** How often to check the nodes, in seconds. */
      probeSeconds: z.number().int().min(5).max(600).default(15),
      /** Tier per `<provider>/<model>`, where the size-based guess is wrong. */
      tiers: z.record(z.string(), meshTierSchema).default({}),
      /** Tasks running at once across the mesh. */
      maxTasks: z.number().int().min(1).max(16).default(4),
    })
    .default({ enabled: false, nodes: {}, probeSeconds: 15, tiers: {}, maxTasks: 4 }),

  /**
   * Sentry mode (`/sentry`): watch this machine and your LAN for the changes an intruder makes, look into them,
   * and put up reversible shields. Off until you turn it on. See docs/sentry.md.
   */
  sentry: z
    .object({
      /** Minutes between sweeps. */
      intervalMinutes: z.number().int().min(1).max(1440).default(10),
      /** Private networks to watch for new devices, like "192.168.1.0/24". Empty: the ones this machine is on. */
      networks: z.array(z.string().regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/)).default([]),
      /** Shields sentry may put up without asking: blocking an outside address, quarantining a file you own. */
      autoShields: z.array(z.enum(['block-ip', 'quarantine-file'])).default(['block-ip', 'quarantine-file']),
      /** How long an automatic address block lasts, in minutes. */
      blockMinutes: z.number().int().min(1).max(10080).default(60),
      /** Failed SSH logins from one address in one sweep that count as an attack. */
      loginThreshold: z.number().int().min(3).default(10),
      /** Have the sentry agent look into medium and worse findings (when the main agent is free). */
      investigate: z.boolean().default(true),
      /** Also send alerts to your Telegram bot's users, when the bot is set up. */
      telegram: z.boolean().default(true),
    })
    .default({
      intervalMinutes: 10,
      networks: [],
      autoShields: ['block-ip', 'quarantine-file'],
      blockMinutes: 60,
      loginThreshold: 10,
      investigate: true,
      telegram: true,
    }),

  swarm: z
    .object({
      agents: z.array(swarmAgentSchema).default([]),
      maxAgents: z.number().int().min(1).max(12).default(6),
      /**
       * Messages agents may send each other between two of yours, a backstop against runaway chatter.
       * Anything you type resets it. 0 means no limit.
       */
      maxMessages: z.number().int().min(0).default(60),
      /** Let agents add teammates mid-run. Off by default: the team you start is the team you get. */
      allowSpawn: z.boolean().default(false),
    })
    .default({ agents: [], maxAgents: 6, maxMessages: 60, allowSpawn: false }),

  /**
   * Compaction is always on and cannot be disabled. The trigger can be lowered but never raised above
   * 80% of the context window, and the chat is held (nothing is sent) until compaction completes.
   */
  compaction: z
    .object({
      threshold: z.number().min(0.3).max(0.8).default(0.8),
      /** Newest messages kept verbatim; shrinks automatically when the context is still too large. */
      keepRecent: z.number().int().min(1).default(6),
    })
    .default({ threshold: 0.8, keepRecent: 6 }),

  mcpServers: z.record(z.string(), mcpServerSchema).default({}),
  /**
   * Tool calls an agent may make in one turn before it stops and waits for you. 0 (the default) means no limit:
   * long tasks run until they are done, with compaction keeping the context in bounds and loop detection keeping
   * the model moving.
   */
  maxToolIterations: z.number().int().min(0).default(0),
  /**
   * Notice the model going round in a loop and get it moving again without stopping the work: a reply that
   * starts repeating itself is cut off and resumed, and repeating the same calls gets a reminder each time.
   */
  loopDetection: z.boolean().default(true),
  /**
   * Learning from tool calls (docs/learning.md): one-line lessons from calls that failed and were then fixed,
   * and skills saved from long tasks that went well. On by default; /lessons off turns it off.
   */
  learning: z
    .object({
      enabled: z.boolean().default(true),
      /** System-prompt tokens that learned lessons and learned skills may take together. */
      budget: z.number().int().min(0).max(8000).default(600),
      /** Lessons kept per project and per model family. */
      maxLessons: z.number().int().min(1).max(200).default(30),
      /** Offer to save a task as a skill when it took at least this many tool calls; 0: never offer. */
      skillAfterCalls: z.number().int().min(0).default(8),
    })
    .default({ enabled: true, budget: 600, maxLessons: 30, skillAfterCalls: 8 }),
  /** /goal: keep working toward a condition, turn after turn, until a check says it holds (docs/goal.md). */
  goal: z
    .object({
      /**
       * Turns a goal may start on its own before it pauses for you (/goal resume grants as many again).
       * 0, the default: no limit, for long tasks on local models that take many turns.
       */
      maxTurns: z.number().int().min(0).default(0),
      /** How long one quality gate (a shell command set with /goal gate) may run, in seconds. */
      gateTimeoutSec: z.number().int().min(5).max(3600).default(300),
      /**
       * When the goal looks met, the running model checks the work once more in a session of its own (no
       * conversation, no tools, no reasoning), from the goal, the summary, the diff and the gates' output. Work it
       * finds missing goes to a fresh session. See docs/goal.md.
       */
      finalCheck: z.boolean().default(true),
      /** Fresh sessions the final check may start for one goal before it pauses for you. */
      handoffs: z.number().int().min(0).max(10).default(2),
      /** How much of the diff the final check reads, in characters. */
      diffChars: z.number().int().min(2000).max(200_000).default(14_000),
    })
    .default({ maxTurns: 0, gateTimeoutSec: 300, finalCheck: true, handoffs: 2, diffChars: 14_000 }),
  // `nacre` is the theme's name from before the rename.
  theme: z.preprocess((v) => (v === 'nacre' ? 'nexus' : v), z.enum(['nexus', 'mono'])).default('nexus'),
  /** Show agents' reasoning in full in the terminal UI (toggle with ctrl+t or /thinking). */
  showThinking: z.boolean().default(false),
});

export type Config = z.infer<typeof configSchema>;
export type PartialConfig = Record<string, unknown>;
