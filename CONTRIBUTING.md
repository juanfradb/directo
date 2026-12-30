# Contributing to Directo

Directo is an open-source, zero-intermediary public good licensed under MIT. Contributions to the protocol spec (`docs/SPEC.md`), `@directo/core`, `@directo/relay`, `@directo/cli`, and `@directo/web` are welcome!

## Local Development

```bash
npm install
npm run build
npm test
npm run cli -- demo
```

## Guidelines

1. **Zero central backend:** Never introduce mandatory proprietary APIs, trackers, or custodial payment lock-in.
2. **Protocol compatibility:** Any change to DOCP-1 event kinds (`38400–38406`) or tags must update `docs/SPEC.md` and include regression tests in `tests/directo.test.ts`.
3. **Verify before pushing:** Ensure `npm run build` and `npm test` pass cleanly with zero warnings.
4. **Never pollute public relays in automated tests:** Automated tests must run against an ephemeral local `DirectoRelay` (`port: 0`), not public Nostr relays.
