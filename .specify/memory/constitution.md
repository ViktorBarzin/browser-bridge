# browser-bridge Constitution

## Core Principles

### The protocol document is the contract
`docs/protocol.md` defines every route, SSE frame, Redis key and exit code, and it wins over every README. A change to the wire changes that file in the same commit. Old CLIs and store copies of the extension must keep working against a newer server, so add fields and routes and never repurpose them.

### Enrolled browsers keep their extension id
The signing key in Vault fixes the extension id. `key`, `update_url` and `externally_connectable` in `extension/manifest.json` stay as they are, and `extension/manifest.json`, `extension/package.json` and `client/version.go` always carry the same version.

### The extension runs only code it ships
Every page script is a function in `extension/src/page.ts`. No command accepts caller-written JavaScript, because the Chrome Web Store rejects an extension that runs code it did not ship.

### The human sees every action
Actions run with no approval and no denylist, by the owner's choice. The debugging banner, the cursor overlay, the popup feed and the local Stop button are the human's controls, and every change must keep them working.

### Versioned Redis writes, one replica
Every mutable Redis record carries an integer `ver`, compared inside a Lua script, never as serialised JSON. The server's stream hub and blobs live in process memory, so it runs as one replica.

Working rules for agents live in AGENTS.md; this file holds only what a plan for this repo must respect.

**Version**: 1.0.0 | **Ratified**: 2026-12-12 | **Last Amended**: 2026-12-12
