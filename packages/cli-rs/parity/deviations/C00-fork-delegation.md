# C00: Fork commands use the TypeScript CLI

The native CLI lists and parses the fork's `import`, `migration`, `recall`, `proxy` and `worker`
commands with the same grammar and help as TypeScript. Their implementations stay
in TypeScript, like the existing `uninstall`, `plugin` and `serve` delegates.

After parsing, these commands flush telemetry and forward the original process
arguments through `opencode_service::delegate::forward`. This preserves stdio,
exit status and platform-specific worker service handling. It requires the
TypeScript executable selected by `OPENCODE_TS_BIN` or the normal service resolver.

The command-tree and help parity tests include every fork command; none is masked.
