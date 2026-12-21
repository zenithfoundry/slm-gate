# The npm install flow

What happens, step by step, when you install `slm-gate` from npm and let an AI assistant set it up with the
[AI setup prompt](ai-assisted-setup.md). Rather do it yourself? Follow [Install](install.md) instead.

1. Install [Node.js 22 or newer](https://nodejs.org) and [Ollama](https://ollama.com/download) yourself. The
   assistant can't install them for you.
2. Run `npm install -g @zenithfoundry/slm-gate`.
3. Open your AI assistant (Claude Code, Codex, Gemini CLI or a chat app) and paste
   [the prompt](ai-assisted-setup.md#the-prompt).
4. It checks your computer: macOS or Linux, at least 16 GB of memory, Node.js, Ollama, and that `slm-gate` is
   installed. If something is missing, it stops and waits for you.
5. It looks around without changing anything: existing settings, downloaded models, your coding tools, an old git
   checkout, a toolbox.
6. It asks you up to 7 questions, one at a time:
   - whether the computer is mainly for AI or for everyday work
   - which coding tools should use `slm-gate`
   - how you pay for each tool's AI
   - which AI company you use most, and your plan
   - whether you use a toolbox
   - which [profile](profiles.md) you want
   - whether you want any extras
7. It shows the full plan (files, commands, model downloads) and waits for your yes.
8. It creates your settings file with `slm-gate init`, sized to your computer's memory
   ([which models fit](../reference/hardware.md)).
9. It downloads the two local models with `ollama pull`.
10. It connects each coding tool to `slm-gate`. If you agreed, it also sends that tool's AI requests through
    `slm-gate`, and adds your toolbox and plan.
11. You type any keys into the settings file yourself. They never go in the chat.
12. It runs `slm-gate restart`, which starts the background service and loads both models.
13. It proves everything works ([what to ask for](ai-assisted-setup.md#checking-the-assistants-work)):
    - `slm-gate doctor` ends with `READY`
    - `ollama ps` shows both models loaded
    - you quit and reopen each tool, and it shows `slm-gate` as connected
    - one test message goes through `slm-gate`
14. It hands over: every file it changed and its backup, how to undo each change, and anything left for you to do.
15. You are installed and configured for your machine's capabilities. Now it will start to work between you and
    your agent.

What to do day to day, and when something does not start: [Daily use](daily-use.md).

---

Next: [Set up with an AI assistant](ai-assisted-setup.md)
