# Float Todo

A beautiful floating todo app for macOS that stays on top of all windows. Features gamified meme-cat agents that roam your screen as reminders for pending tasks.

## Features

- **Always-on-top floating window** — compact Dynamic Island mode when no tasks
- **Apple-like glassmorphism** — light/dark themes with SF Pro typography
- **Meme cat agents** — 10 iconic internet cat memes (Grumpy Cat, Nyan Cat, etc.) roam your screen for pending tasks
- **Pet interactions** — cats shoot each other with angry emojis when they align
- **Task management** — add, edit, complete, comment, assign projects and pets
- **macOS notifications** — get notified when tasks change
- **Telegram integration** (optional) — sync tasks via Hermes agent for reminders from Telegram
- **Open source** — each user has their own local data

## Getting Started

### Prerequisites
- Node.js 18+
- macOS (for the floating window and notifications)

### Install & Run
```bash
git clone https://github.com/YOUR_USERNAME/float-todo.git
cd float-todo
npm install
npm start
```

### Build macOS App
```bash
npm run build
# Output: dist/Float Todo-*.dmg
```

### Install
```bash
cp -R "dist/mac-arm64/Float Todo.app" /Applications/
xattr -dr com.apple.quarantine "/Applications/Float Todo.app"
```

## Telegram Integration (Optional)

Float Todo can sync tasks to a [Hermes](https://github.com/nousresearch/hermes-agent) agent for Telegram reminders.

1. Install and configure Hermes agent
2. Set environment variables:
   ```bash
   export HERMES_PATH=/path/to/hermes
   export HERMES_TARGET=telegram:YOUR_CHAT
   ```
3. The Hermes skill is in `~/.hermes/skills/productivity/float-todo/SKILL.md`

## Data Storage

Tasks are stored locally in:
```
~/Library/Application Support/floating-todo/todos.json
```

Each user has their own data. No shared database or server required.

## MCP Integration (Claude Desktop)

Float Todo includes an MCP server so Claude (or any MCP client) can read and manage your tasks.

### Setup
The MCP server is at `mcp-server.js`. To connect it to Claude Desktop, add this to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "float-todo": {
      "command": "node",
      "args": ["/path/to/float-todo/mcp-server.js"]
    }
  }
}
```

### Available Tools
- `list_tasks` — List all tasks (pending + done)
- `add_task` — Add a new task
- `complete_task` — Mark a task as done
- `uncomplete_task` — Reopen a task
- `delete_task` — Delete a task
- `edit_task` — Edit task title
- `add_comment` — Add a comment to a task
- `assign_project` — Assign a project
- `assign_pet` — Assign a cat pet
- `clear_completed` — Remove all completed tasks

### Resources
- `float-todo://tasks/pending` — Pending tasks only
- `float-todo://tasks/all` — All tasks

## License

MIT


## Monitoring Agent (Screen + Audio)

Float Todo includes a 24/7 monitoring agent that watches your screen, detects
meetings, captures system audio (without touching the mic), and produces daily
notes plus morning/evening briefs sent to Telegram.

- **Eye widget**: a small eye icon at the top center of the screen. Click it to
  toggle monitoring on/off.
- **Screenshots**: captured every 60s and analyzed with a vision model.
- **Meeting audio**: when Zoom/Teams/Slack/Meet is detected, system audio is
  captured via ScreenCaptureKit (no mic interference) and transcribed with Whisper.
- **Daily notes**: `~/Library/Application Support/floating-todo/monitoring/notes/YYYY-MM-DD.md`
- **Briefs**: morning (8am) and evening (6pm) summaries sent to Telegram.

### Requirements
- macOS 13+ (ScreenCaptureKit)
- Python 3 with `openai`, `openai-whisper` (pip install)
- `whisper` CLI on PATH
- OpenRouter API key in `~/.hermes/.env` (OPENROUTER_API_KEY)
- Hermes + Telegram configured (HERMES_PATH, HERMES_TARGET) for briefs

### Config
`~/.float-todo/monitor.json` — enable/disable, intervals, models, brief hours.
