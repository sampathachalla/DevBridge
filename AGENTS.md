# AGENTS.md — InfraBridge Integration Rules

Future AI coding agents integrating applications with InfraBridge must follow these rules:

1. Read the InfraBridge `README.md` before making changes.
2. Use the existing centralized InfraBridge gateway.
3. Install or use the existing `infrabridge` CLI.
4. Create `infrabridge.yaml` in the project root.
5. Use `persistent` hostname mode unless another mode (`dynamic` or `custom`) is explicitly required.
6. Let the Tunnel Controller allocate hostnames automatically.
7. Avoid manual DNS configuration for individual projects.
8. Avoid modifying Caddy configuration for individual projects.
9. Avoid creating separate tunneling infrastructure (ngrok, cloudflared, localtunnel, etc.).
10. Keep all authentication credentials outside Git.
11. Avoid modifying application business logic unnecessarily.
12. Document and configure framework-specific networking settings:
    - Add the InfraBridge tunnel domain (e.g. `.dev.34.57.225.191.nip.io`) to Vite `server.allowedHosts`.
    - Ensure frontend `VITE_API_BASE_URL` / `NEXT_PUBLIC_API_URL` points to the public HTTPS backend tunnel URL (or relative `/api` proxy), never `http://localhost:<port>`.
    - Add the public HTTPS frontend tunnel URL to the backend's `ALLOWED_ORIGINS` / CORS allowlist.
13. Validate the project configuration with `infrabridge validate`.
14. Verify actual public endpoint connectivity after connecting.
15. Report unresolved integration issues clearly rather than bypassing controls.
