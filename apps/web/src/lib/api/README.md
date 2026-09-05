# Wire contract types

Contributor-facing documentation (not user-facing product copy). This
directory holds the types the frontend shares with the backend over the
command boundary — auditable source, intentionally public.

## Layout

```
api/
├── types.ts   # every type that crosses the wire (snake_case JSON)
└── errors.ts  # ApiErrorResponse, the error shape callers classify on
```

The HTTP client and the mock server that used to live here are gone with the
browser client. Transport is IPC only: the frontend speaks Tauri commands to
the local engine, and the authoritative wire shapes are the Rust command
layer's structs (`apps/desktop/src/commands/*.rs`), pinned by key-set tests
against `crates/mondview-server/src/wire.rs`.

Surfaces call the transport (`@/lib/transport`), never the wire directly:

```ts
import { transport } from "@/lib/transport";

const account = await transport.account.get();
const notes = await transport.notes.list();
```
