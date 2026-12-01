Work in /home/michaelpeele/ai-projects/looparr. Host UI down all night. Diagnose and restore.

Goal: restore Looparr UI/API at http://127.0.0.1:4188, then verify build-hide route works.

First read AGENTS.md, workflow.md, HEALER_STATE.md, AUTH_FAILURE_UI.md, and .project_documents/PROMOTION.md. Never run raw docker compose build/up. Promotion only via npm run restart:looparr -- --dry-run then npm run restart:looparr. Do not push. Do not touch unrelated dirty/untracked files: .project_documents/PLAN-build-overflow-host.md, .env.openrouter-raspberrypi, .env.openrouter-smolpp-ai, looparr-a-open.yml, .tmp-*, logs/.

Known history:
- HEAD was b5bb9d1 fix(ui): repair build hide actions. It changed hide UI, hide-all button, host reservation leak fix, host-busy log throttle, and reseed test fallback.
- Full npm test passed before commit.
- Commit promoted successfully at 2026-11-29T06:08Z. Image sha256:7f792c74efa41eec9ca62b2ead7363d4c261c7418348e4c36021b34d075d6bbe. Container 15a159222858ac4c15fd03a0d635a9b3f9ca765fada1b6ac8712b732c5ebf1aa.
- After promotion: container running healthy, API OK, watchdog OK, served assets matched local hashes, container source files matched local hashes.
- User then approved restarting looparr-host-executor.service despite active children.
- Restart ran at 2026-11-29 07:32:37 EST. Service active/running, main PID 3010719, listening on http://172.17.0.1:4187. No "No cookie auth credentials found" lines after restart.
- After that restart, API died: POST /api/builds/hide-route-check/hide got curl (56) Recv failure: Connection reset by peer, HTTP 000. GET /api/state timed out: curl (28), HTTP 000.
- docker ps showed looparr Up 6 hours (unhealthy). docker inspect showed running unhealthy with the promoted image. ts-looparr was unaffected.
- A recovery dry-run npm run restart:looparr -- --dry-run was started and moved to background shell sh_2274e3b95001XvuEJxW1c5QnaA. Before starting another promotion, check ps and /tmp/opencode/looparr-restart.lock so no duplicate runs.

Investigate root cause first, especially docker logs looparr, host-executor journal, container healthcheck, and why the API stopped responding after executor restart. Restore service using the safe promotion helper. Then verify:
- looparr container running healthy
- GET http://127.0.0.1:4188/api/state returns OK
- npm run watchdog:check passes
- served /, /app.js, /styles.css hashes match local files
- hide route is present and works; avoid treating a stale 404 {"error":"not found"} as success

Report concise findings, actions, and final health. No push.
