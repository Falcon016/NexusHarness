Chat templates used by the prompt-reuse tests (`test/prompt-reuse.test.ts`) and the offline benchmark
(`scripts/bench-prompt-reuse.ts`). They are copied unchanged from llama.cpp's `models/templates`
(https://github.com/ggml-org/llama.cpp, MIT), which collects the templates published with each model:

- `Qwen3.5-4B.jinja`: Qwen 3.5 (Apache-2.0). Wraps every reply in the current turn in `<think>`, empty when no
  reasoning is given, and drops them all once a new user message appears.
- `Qwen-Qwen3-0.6B.jinja`: Qwen 3 (Apache-2.0). Shows reasoning in the current turn only when it is given.
- `openai-gpt-oss-120b.jinja`: gpt-oss (Apache-2.0). Reads reasoning from a `thinking` field, which llama.cpp does
  not fill from `reasoning_content`, so it never shows the model its earlier reasoning there.
- `muse-glimmer.jinja`: Muse Glimmer (Apache-2.0). Addresses each message to a recipient (`to=self`, `to=<tool>`,
  `to=user`) and writes tool calls as `<atem:function_calls>`; used by `test/leaked-calls.test.ts`.
