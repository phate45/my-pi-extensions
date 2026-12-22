# TensorX provider

`extensions/my-stuff/tensorx-provider.ts` registers the `tensorx` provider and its model
catalog, and spreads requests across several API keys.

TensorX meters each key independently, so a 429 on one key is survivable by reissuing the
same request on another. That is the whole reason the pool exists.

## Models and reasoning

The catalog includes MiniMax M3, MiniMax M3.1 Flash, DeepSeek V4.1 Flash 1017 and 1214,
DeepSeek V4 Pro, Qwen4 35B A3B, GLM 5.3 Flash, GLM 5.3, and Kimi K3. The catalog drops
Qwen3.5 9B, Qwen3.8 Flash Next, and DeepSeek V4 Flash 0731.
Update saved model selections that refer to those IDs; the extension does not alias them.

MiniMax M3 and M3.1 Flash use `chat_template_kwargs.thinking_mode`, never
`reasoning_effort`:

- `off` selects `disabled`.
- `minimal`, `low`, and `medium` select `adaptive`, letting the model decide whether to reason.
- `high`, `xhigh`, and `max` select `enabled`, forcing reasoning without grading its depth.

The extension uses the same `reasoning_effort` mapping for DeepSeek V4.1 Flash 1017 and
1214: `off` sends `none`,
`minimal` and `low` send `low`, `medium` through `xhigh` send `high`, and
`max` sends `max`. GLM 5.3 Flash differs at `xhigh`, which sends `max`.
DeepSeek V4 Pro retains its boolean `chat_template_kwargs.thinking` switch.

Qwen4 35B A3B reasons only when a request carries `reasoning_effort`, so `off` sends none.
TensorX accepts every effort value but does not grade depth by it: any value except `none`
turns thinking on. The catalog therefore passes pi's level through unmapped and declares no
`xhigh` or `max`. It accepts text and images and costs $0.06 input, $0.003 cache read, and
$0.36 output per million tokens, under the same local 512,000 and 64,000 token caps.

MiniMax M3.1 Flash and DeepSeek V4.1 Flash 1017 accept text and images, with local caps
of 512,000 context tokens and 64,000 output tokens. Per million tokens, MiniMax costs
$0.30 input, $0.08 cache read, and $1.20 output. The 1017 model costs $0.50 input,
$0.13 cache read, and $1.50 output. Both use the input rate for cache writes.

DeepSeek V4.1 Flash 1214 accepts text and images. It uses TensorX's published limits of
1,048,576 input tokens and 64,000 output tokens. Per million tokens, TensorX lists
$0.33 input, $0.066 cache read, $1.32 output, and $0 cache write.

## Decision models

The extension registers three [TensorX decision models](https://docs.tensorx.ai/api-reference/decision-models.md)
as Pi classifiers. They don't appear in `/model`.

| Model ID | Input | Context | Input / 1M tokens |
| --- | --- | ---: | ---: |
| `cloudflare/clef-flash` | text, images | 16,384 | $0.09 |
| `cloudflare/clef-2` | text, images | 16,384 | $0.24 |
| `nvidia/nemotron-3.5-decision-8b` | text | 131,072 | $0.05 |

All three accept structured JSON state and charge nothing for output. Start Pi with
`pi --tools +codemode` and use `models.getAvailableOfType("classifier", "tensorx")` and
`models.classify()` from codemode. Extensions can call `ctx.modelRegistry.classify()` instead.
Pi's System One adapter posts to TensorX's `/v1/systemone` alias and accepts up to four PNG,
JPEG, or WebP images on the Clef models. Classifier calls use Pi's resolved TensorX credential,
not the chat key pool, and don't retry automatically because TensorX can bill a timed-out request.

## Extension-free runs

A pi run started with `--no-extensions` never sees this provider, so
`tensorx-models.json` carries the same provider block and chat catalog in pi's `models.json`
shape for a host to install there. `just generate-tensorx-models` rewrites it, and
`tests/unit/tensorx-models.test.ts` fails while it differs from the catalog. When the
extension is enabled as well, its registration replaces the `models.json` list for
`tensorx`, so the two never merge. Decision models need the extension to register their adapter.

## Keys

`~/.pi/agent/tensorx-keys.json`, mode 0600, outside this repo:

```json
{
  "keys": [
    { "key": "sk-...", "label": "one" },
    { "key": "sk-...", "label": "two", "enabled": false }
  ]
}
```

A bare string works in place of an object; the label then defaults to `key-<n>`. `enabled:
false` keeps an entry on file without ever leasing it. Duplicate keys are dropped, because
two entries holding one key would look like two lanes while sharing one quota.

When the file is absent it is created from the `tensorx` entry in `auth.json`, so a fresh
machine keeps working before any keys are added. The extension honors
`PI_CODING_AGENT_DIR`.

## When rotation engages

Below two keys the provider registers exactly as a plain provider does and pi resolves the
single credential itself. At two or more, requests route through a wrapper that leases one
key each, picking fewest-in-flight and then least-recently-used, so concurrent subagents
land on different keys.

A failed request rotates only when the key is at fault:

- **429** cools the key for `cooldownMs`, or for the server's `retry-after` when it sends
  one, and retries on the next key.
- **401/403** cools the key for `invalidCooldownMs` and retries on the next key.
- **Anything else** is relayed to pi untouched. A 500 or a dropped socket is not a key
  problem, and rotating on it would burn the pool on a fault no other key can fix.

Events reach the session only once an attempt is healthy, so a rotated attempt never leaves
a half-written message for the retry to duplicate.

When every key is cooling, the request waits for the earliest one to recover rather than
failing immediately. `rotationBudgetMs` caps that total wait; past it the request fails with
a message naming the attempt count and the last provider error.

The 429 status is read through a fetch wrapped around the request. pi-ai invokes
`onResponse` only after the SDK call resolves, so on a 429 the SDK throws first and the
status never surfaces there.

## Where the leased key has to go

A lease sets both `apiKey` and the `Authorization` header on the attempt, and setting only
the first sends the wrong key.

The registration declares `authHeader: true`, so before the wrapper is ever called pi
resolves its own credential (CLI, then `auth.json`, then env) and puts `Authorization:
Bearer <that key>` in the request headers. pi-ai merges caller headers over its client
defaults, and openai-node ranks `defaultHeaders` above the key the client was constructed
with. An inherited header therefore outranks the lease and pins every attempt to one key,
which looks exactly like rotation working: the pool leases three keys, three requests go
out, and all three carry the first.

`tests/unit/rotating-stream-wire.test.ts` drives the real pi-ai adapter and asserts the
`Authorization` that reaches an observed request. Asserting `options.apiKey` against a
stubbed adapter cannot see any of this.

## Config

Under `extensions.tensorx-provider.config` in bundle settings:

| Key | Default | Meaning |
| --- | --- | --- |
| `cooldownMs` | 20000 | Rest after a 429 with no `retry-after` |
| `invalidCooldownMs` | 600000 | Rest after a 401/403 |
| `rotationBudgetMs` | 60000 | Ceiling on rotating and waiting before failing the request |

## The missing feature flag

Every other entrypoint in `extensions/my-stuff/` carries `featureFlag: "myStuff"`. This one
does not, and that is load-bearing rather than an oversight.

advisor drives pi with its own bundle settings (`advisorlib/advisor-pi-settings.json`),
which set `myStuff: false` and so disable the whole folder. advisor also selects `tensorx`
as its provider. Behind that flag, this extension would not register and every advisor run
would fail to resolve its model.

`tests/unit/tensorx-provider.test.ts` pins this: one case replays advisor's settings and
asserts the provider still registers. Turning it off per-extension through
`extensions.tensorx-provider.enabled` still works, which is the supported way to disable it.

## Inspecting

`/tensorx` prints one row per key with rotation state, cooldown remaining, in-flight count,
and per-key success, 429, auth-failure, and error counters. Key material is masked.
