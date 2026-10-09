# Connecting agents (MCP)

remstow speaks the Model Context Protocol (MCP), so Claude Code, Cursor or any
other MCP client can read notes you have shared and propose changes for you to
review. This page says what works today and what is coming.

## The web app: not yet

The web app has no agent connection yet. Its Settings page says so, and the
controls for sharing notes with agents and reviewing their proposals are hidden
until there is something on the other end.

What is coming is `remstow-bridge`, a small program you run yourself, on your
own machine or your own server:

- You approve the bridge from the web app. It receives a key that opens only
  the notes you have shared, never the private ones.
- It serves those notes to your agent over MCP on standard input and output,
  the way a local MCP server normally runs.
- Anything the agent writes is sealed by the bridge and uploaded as a
  proposal. Nothing lands in your notes until you accept it in the web app.
- The remstow server stores what the bridge uploads but cannot read it. It
  never holds a model provider's API key and never calls a model.

This page will carry the install and configuration steps when the bridge ships.

## The desktop app (paused)

The desktop app is paused while the web app is the priority, but its agent
connection works. It runs the MCP server itself, on this machine only:

1. Open the app and go to **Settings**, **MCP**, **Add MCP client**.
2. Choose which folders the client may read, then copy the token it shows. It
   is shown once.
3. Add the client configuration the dialog gives you. The app's binary, run
   with `--mcp-stdio`, forwards an agent's requests to the running app over
   the loopback interface, and only there.

Each client gets its own token. Revoke it from the same Settings section;
requests carrying it then fail at once.

## Older instructions

Earlier versions of this page described pairing a client against a hosted
server at `/mcp` on port 3000. That path belonged to a hosted relay that is
being retired, and it is not how the web app will connect agents. Ignore any
copy of those instructions you find.
