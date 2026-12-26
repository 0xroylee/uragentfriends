# @gettomo/sdk agent guide

## Module owners

| Area | Owner |
| --- | --- |
| `gettomo rpc` stdio transport, legacy `createTomoClient`, internal `createRpcClient` with Space methods | `src/client.ts` |
| Public exports and finite choices (`runtime`, `preset`, `status`) | `src/index.ts`, `src/choices.ts` |
| Space, Bots, Threads, Thread Groups and operation collection | `src/space.ts` |
| Lazy `sequence`, `parallel`, `branch` and in-memory `goal` tracking | `src/workflow.ts` |
| Stateless messenger helpers: `sanitizeThreadContext`, `renderTurnChecklist`, `extractTurnAnswer`, `splitMessage` | `src/helpers.ts` |
| Public `TomoError`, error codes, exit status mapping, and wire types | `src/errors.ts`, `src/types.ts` |
| Unit, tarball, and subprocess e2e checks | `test/`, `bun run package:sdk`, `tests/integration/rpc-sdk.test.ts`, `tests/integration/sdk-spaces.test.ts` |

## Invariants

1. **Standalone Node 20+ and Bun 1.4.4+ package.** `scripts/architecture.ts` enforces zero runtime dependencies, zero `@gettomo/*` imports, and zero `bun:*` modules or `Bun` globals in `src/`; use `node:*` built-ins only and verify tarball output with `bun run package:sdk`.
2. **Wire parity.** Derive finite types from named values and keep them aligned with core. Validate raw inputs at the boundary and preserve existing method signatures and wire values. Use the public entry point in consumer examples.

`[Symbol.asyncDispose]` is attached at runtime when `Symbol.asyncDispose` exists. Published ES2022 declarations expose `close(): Promise<void>`, so strict `lib: ["ES2022"]` consumers need no additional lib flags.
