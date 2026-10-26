# Wire contract types

Contributor-facing documentation (not user-facing product copy). This
directory holds the HTTP client for the Rust API server and the types the
frontend shares with it -- auditable source, intentionally public.

## Layout

```
api/
├── client.ts  # the HTTP client for /api/v1 (session cookie auth)
├── types.ts   # every type that crosses the wire (snake_case JSON)
└── errors.ts  # ApiErrorResponse, the error shape callers classify on
```

Surfaces call the transport (`@/lib/transport`), never the client directly.
The transport seals and opens note content in the browser, so nothing a
component handles is ciphertext:

```ts
import { transport } from "@/lib/transport";

const account = await transport.account.get();
const notes = await transport.notes.list();
```
