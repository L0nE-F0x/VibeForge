# Local AI over Google Colab + Pi Harness Plan

**Status:** Queued / parked for founder review (2026-12-08)
**Baseline:** `v3.26.0` (`2e081fc`)

## Goal

Let VibeForge's existing **Settings → Local AI** and **Cloud / Local** switch drive coding sessions (and optionally Viby) on a remote GPU server running in **Google Colab** (using the 2,000 monthly Colab Compute Units bundled with **Google AI Ultra**), with **Pi** supported as a 4th Local AI coding harness alongside OpenCode, Claude Code, and Codex.

---

## 1. Verified Context & Architecture

### Google AI Ultra + Colab realities
- **Compute allowance:** Google AI Ultra includes **2,000 Colab Compute Units (CCUs)/month** (check under Colab *Settings → Subscription*), priority **L4 / A100 / H100** access, and **background execution** (up to 24 hours even with the browser tab closed).
  - Rough burn rates: L4 ~1.7 CU/hr, A100 ~5.5–9 CU/hr (~220–350 hrs/mo), H100 ~18+ CU/hr (~100 hrs/mo). Disconnect runtimes when idle.
  - Ultra also typically bundles separate **Google Cloud credits** ($100/mo via Google Developer Program / AI Studio) independent of Colab.
- **ToS boundary:** Colab's FAQ disallows SSH/tunnels/remote UIs on *free* runtimes, but explicitly lifts remote-control restrictions on **paid plans with a positive compute-unit balance** (excluding banned abuses such as crypto mining or auto-restart bots). Sessions remain ephemeral (max ~24h; local disk resets on recycle).
- **Recommended transport — Tailscale in userspace networking mode:**
  - Colab containers lack `/dev/net/tun` and `CAP_NET_ADMIN`, so standard `tailscaled` fails.
  - Running `tailscaled --tun=userspace-networking` + `tailscale up --auth-key=<reusable-ephemeral-key> --hostname=colab-gpu` + `tailscale serve --bg <port>` exposes the inference server privately to your tailnet at a **stable HTTPS URL** (`https://colab-gpu.<your-tailnet>.ts.net`).
  - Because traffic stays private to the tailnet, it works with VibeForge's **keyless** Local AI design (`docs/principles.md`), never exposes your GPU publicly, and never requires pasting a fresh URL each session.
  - Alternative (`cloudflared` quick tunnel / `ngrok`) works in one line, but creates an ephemeral public URL and needs Bearer-token auth if you want to prevent public GPU abuse.

### What VibeForge already supports today
- **Settings → Local AI → "Already running, or on another machine"** (`src/ui/components/LocalCard.tsx`) accepts any `http://` or `https://` URL (`normalizeLocalUrl` in `src/shared/local.ts`), probes `/v1/models` (plus `/props` and Ollama's `/api/tags` & `/api/ps`), discovers models, keeps cloud CLI configs untouched, supports keeping **Viby on Cloud** while coding on Local (or moving Viby to Local too), supports **Also switch saved Agents to Local**, and keeps Cloud/Local **Continue** histories separate.
- **Installed CLIs on this machine (checked 2026-12-08):** `claude`, `opencode`, `codex`, `pi`, and `tailscale` are all on `PATH`.
- **Protocol nuance:**
  - **OpenCode** uses standard OpenAI `/v1/chat/completions` (`@ai-sdk/openai-compatible`) — works with any inference server.
  - **Claude Code** uses Anthropic `/v1/messages` (`ANTHROPIC_BASE_URL` without `/v1`) — works natively with **Ollama v0.14+**, **recent vLLM**, and **recent `llama-server`** (requires large context: e.g. `OLLAMA_CONTEXT_LENGTH=65536`, or `--enable-auto-tool-choice` + model-specific `--tool-call-parser` in vLLM).
  - **Codex** uses OpenAI `/v1/responses` (`model_providers.vibeforge_local.wire_api="responses"`).
  - **Strict Offline Mode** (`src/core/service/core.ts`, `electron/ipc.ts`) intentionally blocks non-loopback Local AI URLs, so it must be off when using a remote/Tailscale/Colab server.

---

## 2. Planned Rollout Items

### A. VibeForge Local AI polish for remote / Colab / vLLM servers
1. **Bump non-loopback probe timeout** in `src/core/local.ts` (`probeLocalServer`, line 169): currently `isLoopback ? 1200 : 2500`. Raise non-loopback timeout (e.g. `8000ms`) so Tailscale DERP relays (common with Colab userspace networking), cold tunnels, or servers busy prefilling don't falsely time out on Connect/status checks.
2. **Parse vLLM's `max_model_len`** in `src/core/local.ts` (`probeLocalServer`, lines 252–257): check `positiveInt(m.max_model_len)` alongside `context_length`, `max_context_length`, and `meta?.n_ctx_train` so vLLM endpoints display the memory-window badge and trigger the `< 32K` context warning accurately.
3. **Tests:** Add unit test coverage in `tests/unit/local.test.ts` for vLLM `max_model_len` detection and remote timeout defaults.

### B. Add `pi` as a 4th Local AI coding harness
Currently `LOCAL_HARNESSES = ["opencode", "claude", "codex"]`; `pi` is only a standard CLI row (`src/core/engines.ts`).

**Design check before coding:**
- Verify the cleanest per-spawn, non-destructive way to point `pi` at any OpenAI-compatible (or `llama-server`) endpoint **without** editing the user's `~/.pi/agent/models.json` or losing their `~/.pi/agent/settings.json` / extensions / session history:
  - Check `LLAMA_BASE_URL` / `LLAMA_API_KEY` (documented in `/usr/lib/pi-coding-agent/docs/llama-cpp.md` — confirm whether Pi's `llama.cpp` provider works cleanly against Ollama/vLLM `/v1/models` + `/v1/chat/completions` too, or only `llama-server`).
  - If `LLAMA_BASE_URL` is `llama-server`-specific, evaluate spawning `pi` with an ephemeral `--agent-dir` (or generated `models.json` overlay + `--session-dir` pointing at the user's real session dir) vs `pi --provider ... --model ...` flags. Confirm exact CLI behavior against the installed `/usr/bin/pi` binary before implementing.

**Code touchpoints when implementing `pi` harness:**
- `src/shared/local.ts`: add `"pi"` to `LOCAL_HARNESSES` (decide priority order in `auto`, e.g. `["opencode", "claude", "codex", "pi"]` or similar) and add any new spawn env var names to `LOCAL_SPAWN_ENV_KEYS`.
- `electron/pty-host.cjs`: mirror any new env var names in `ALLOWED_SPAWN_ENV`.
- `src/core/types.ts`: add `"pi"` to `LocalHarness` union and update `Run.localHarness` JSDoc.
- `src/core/local.ts`: add `pi` to `HARNESS_FALLBACKS` and implement the `resolved.kind === "pi"` branch in `localEngineSpec()`.
- `src/core/store/config.ts`: accept `"pi"` in `normalizeLocalHarness()`.
- `src/core/service/core.ts`: update missing-harness messages (`requireEngine`, `engineMissingText`).
- `src/ui/components/LocalCard.tsx`: add `pi: "Pi"` to `HARNESS_LABELS` and fallback list.
- `src/core/orchestrator.ts` & `src/shared/orchestrator-settings.ts`: add `pi` to Viby's `local.harness` docs and parser (`clean === "pi"`).
- `src/ui/i18n/{en,de,es,fr,ja,pt,zh}.ts`: update `local.noHarness` (and any Pi-specific note if needed) across all 7 locales so `typecheck` passes.
- `docs/principles.md` & `README.md`: include Pi in the supported Local AI harnesses list.
- Tests: update `tests/unit/local.test.ts`, `tests/unit/local-service.test.ts`, and any orchestrator-settings harness tests.

### C. Ready-to-upload Google Colab notebook (`.ipynb`)
Create a clean, well-documented notebook (e.g. `docs/colab/vibeforge-colab-gpu.ipynb` or `scripts/` — decide location when building) with cells for:
1. GPU check (`nvidia-smi`) and config form fields (server backend: **Ollama** vs **vLLM**, model ID, context length, Tailscale auth key via Colab Secrets `userdata.get("TAILSCALE_AUTHKEY")`, Tailscale hostname default `colab-gpu`, optional Google Drive mount for model weight caching).
2. Tailscale userspace daemon startup (`tailscaled --tun=userspace-networking`, `tailscale up --auth-key=... --hostname=...`, `tailscale serve --bg <port>`) printing the exact `https://colab-gpu.<tailnet>.ts.net` URL to paste once into VibeForge → Settings → Local AI.
3. Server launch:
   - **Ollama path:** install Ollama, `OLLAMA_CONTEXT_LENGTH=65536 ollama serve`, `ollama pull <model>`, verify `/v1/models` and `/v1/messages`.
   - **vLLM path:** install/launch `vllm serve <model> --enable-auto-tool-choice --tool-call-parser <parser> --max-model-len <ctx>`, verify `/v1/models` and `/v1/messages`.
4. Quick smoke-test cell (health check + tool-call test) and reminder to disconnect runtime when finished to preserve CCUs.

### D. Optional (hold unless needed): Keyring-sealed Bearer token for Local AI
- **Not required** if connecting over **Tailscale Serve**.
- Only pursue if we also want to support password/token-protected public tunnels (`cloudflared` / `ngrok`) or authenticated self-hosted gateways.
- Would require an explicit `docs/principles.md` amendment (currently specifies "your own keyless local or home-network server") and storing the optional token in the OS keyring (`electron/keyring.ts`) rather than plain `settings.json`, plus sending `Authorization: Bearer <token>` from `probeLocalServer`, `runLocalBrain`, and harness spawns (without leaking into argv/`ps` or run logs).

---

## 3. Open Decisions When Picking This Up

1. **Colab notebook default backend:** Ship both Ollama + vLLM options in one notebook, or start with Ollama (easiest model switching + native `/v1/messages`) or vLLM (best A100/H100 throughput)?
2. **Transport scope:** Tailscale Serve only (keeps Local AI keyless & aligned with `docs/principles.md`), or also add optional keyring-sealed Bearer token support for `cloudflared`/`ngrok`?
3. **Pi harness mechanism:** Confirm whether `LLAMA_BASE_URL` works cleanly for non-`llama.cpp` OpenAI servers in `/usr/bin/pi`, or if an ephemeral generated `models.json` overlay is needed.
4. **End-to-end verification:** Test the real Colab + Tailscale Serve setup against VibeForge (also ticks off the remote-server check in `docs/todo.md` → *Local AI against a real model server*).
