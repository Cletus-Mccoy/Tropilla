### If saving or Check fails

- **"refused: ... is a private network address"**: the hub blocks private addresses until you allow them. Add the agent's host to `allowedHosts` in `config.json`, such as `"allowedHosts": ["agent.example.com"]`, or set `TROPILLA_ALLOW_PRIVATE_URLS=1` to allow them all. Then restart the hub.
- **"fetch failed"**: nothing answers at that address. When the hub runs in Docker, `localhost` is the hub's own container: use the machine's name or address.
- **Replies stall or arrive all at once** behind a reverse proxy: it must pass streams through unbuffered (and WebSockets for OpenClaw), allow more than a minute of silence, and not limit the hub's requests too tightly.
