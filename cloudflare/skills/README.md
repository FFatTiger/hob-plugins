# Cloudflare agent skills (bundled)

These skills come from Cloudflare's official repository
[cloudflare/skills](https://github.com/cloudflare/skills), vendored at commit
`a1a43d22585ad23bc4e51dc45dd70be030315939` (2026-12-08) so the Cloudflare plugin
can ship them without a network fetch at install time.

- License: Apache License 2.0, see [LICENSE](LICENSE). The skills are
  third-party content under that license; the rest of this repository stays MIT.
- Files are copied unmodified. No symbolic links, no scripts: every skill is
  Markdown plus its bundled references.

## Bundled skills

| Skill | What it covers |
| --- | --- |
| `cloudflare` | Product discovery and the entry point; bundles product references for D1, R2, Pages, Pages Functions, KV, Queues, Workflows, Workers AI, Vectorize, Images, Stream, Hyperdrive, Tail Workers, Cron Triggers, Static Assets, Bindings, Containers, Observability, Secrets Store, Tunnel, Miniflare and more |
| `workers-development` | Running, inspecting and debugging Workers locally (Local Explorer, traces, observability) |
| `workers-best-practices` | Worker and Durable Object runtime patterns, bindings, streaming, testing |
| `wrangler` | Wrangler CLI commands and configuration |
| `cf-cli` | Cloudflare's `cf` CLI for the public API and Workers projects |
| `durable-objects` | Durable Objects state, coordination and storage |
| `agents-sdk` | Building agents with the Agents SDK, including MCP servers |
| `frameworks-on-cloudflare` | Astro, SvelteKit, React Router, TanStack Start, Nuxt, Hono and SPAs on Workers |
| `cloudflare-app-bootstrap` | Connecting bindings, secrets and data to get an app running locally |
| `web-perf` | Web performance work on Cloudflare |
| `workers-profiling` | CPU and memory profiling for deployed Workers and Durable Objects |
| `nextjs-on-cloudflare` | Next.js on Workers with vinext |
| `gateway-workers` | Workers invoked by Gateway HTTP policies |
| `programmable-flow-protection` | Compiled eBPF programs for Magic Transit UDP traffic |
| `cloudflare-one` | Cloudflare One / Zero Trust design and troubleshooting |

Skills that the bundled ones link to relatively are all included, so every
relative link inside this directory resolves. Upstream also ships skills for
Basin, K2, Artifacts, Flagship, Email Service, the Sandbox SDK, Turnstile and
Cloudflare One migrations; those are not bundled, and the `cloudflare` skill
falls back to the linked Cloudflare docs when a named skill is unavailable.
