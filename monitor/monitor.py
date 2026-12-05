#!/usr/bin/env python3
"""Float Todo Monitoring Agent.

Captures screen (screenshots) + system audio during meetings, analyzes with
an LLM (OpenRouter) and Whisper, stores daily notes, and sends morning/evening
briefs to Telegram via Hermes.

Runs continuously. Start/stop is controlled by Float Todo (or run standalone).

Config: ~/.float-todo/monitor.json
Data:   ~/Library/Application Support/floating-todo/monitoring/
"""
import json
import os
import subprocess
import sys
import time
from datetime import datetime, date
from pathlib import Path

HOME = Path.home()
DATA_DIR = HOME / "Library" / "Application Support" / "floating-todo" / "monitoring"
SCREENSHOTS_DIR = DATA_DIR / "screenshots"
AUDIO_DIR = DATA_DIR / "audio"
NOTES_DIR = DATA_DIR / "notes"
STATE_FILE = DATA_DIR / "state.json"
CONFIG_FILE = HOME / ".float-todo" / "monitor.json"
HELPER = Path(__file__).parent / "system_audio"
HERMES_ENV = HOME / ".hermes" / ".env"

MEETING_APPS = ["zoom.us", "Microsoft Teams", "Slack", "Discord", "Webex", "FaceTime"]
MEETING_CHROME_HINTS = ["meet.google.com", "zoom.us", "teams.microsoft.com", "webex.com"]

DEFAULT_CONFIG = {
    "enabled": True,
    "screenshot_interval_sec": 60,
    "audio_chunk_sec": 60,
    "vision_model": "openai/gpt-4o",
    "whisper_model": "base",
    "morning_brief_hour": 8,
    "evening_brief_hour": 18,
    "telegram_target": None,  # falls back to HERMES_TARGET env
    "max_screenshots_per_day": 500,
}


def load_config():
    CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True)
    if CONFIG_FILE.exists():
        try:
            cfg = json.loads(CONFIG_FILE.read_text())
            return {**DEFAULT_CONFIG, **cfg}
        except Exception:
            pass
    CONFIG_FILE.write_text(json.dumps(DEFAULT_CONFIG, indent=2))
    return dict(DEFAULT_CONFIG)


def load_env():
    env = dict(os.environ)
    if HERMES_ENV.exists():
        for line in HERMES_ENV.read_text().splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.strip().split("=", 1)
                env.setdefault(k.strip(), v.strip())
    return env


def load_state():
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text())
        except Exception:
            pass
    return {"last_screenshot": 0, "last_morning": None, "last_evening": None, "processed_screenshots": []}


def save_state(state):
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, indent=2))


def ensure_dirs():
    for d in (SCREENSHOTS_DIR, AUDIO_DIR, NOTES_DIR):
        d.mkdir(parents=True, exist_ok=True)


def run(cmd, timeout=60):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except Exception as e:
        return None


def is_meeting_active():
    # Check for meeting app processes
    r = run(["pgrep", "-ilf", "zoom|teams|slack|webex|facetime"], timeout=5)
    if r and r.returncode == 0 and r.stdout.strip():
        # exclude our own monitor process
        lines = [l for l in r.stdout.splitlines() if "monitor.py" not in l]
        if lines:
            return True
    # Check Chrome tabs for meeting URLs (best-effort via AppleScript)
    try:
        script = 'tell application "Google Chrome" to get URL of active tab of front window'
        r = run(["osascript", "-e", script], timeout=5)
        if r and r.returncode == 0:
            url = r.stdout.strip().lower()
            if any(h in url for h in MEETING_CHROME_HINTS):
                return True
    except Exception:
        pass
    return False


def take_screenshot():
    today = date.today().isoformat()
    d = SCREENSHOTS_DIR / today
    d.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%H%M%S")
    path = d / f"{ts}.png"
    r = run(["/usr/sbin/screencapture", "-x", str(path)], timeout=10)
    if r and r.returncode == 0 and path.exists():
        return path
    return None


def capture_audio(seconds, out_path):
    if not HELPER.exists():
        return False
    r = run([str(HELPER), str(seconds), str(out_path)], timeout=seconds + 15)
    return r is not None and r.returncode == 0 and Path(out_path).exists()


def transcribe_audio(audio_path, model="base"):
    out_dir = Path(audio_path).parent
    r = run(["whisper", str(audio_path), "--model", model, "--output_format", "txt",
             "--output_dir", str(out_dir)], timeout=300)
    txt_path = out_dir / (Path(audio_path).stem + ".txt")
    if txt_path.exists():
        return txt_path.read_text().strip()
    return ""


def analyze_image(image_path, prompt, env):
    """Use OpenRouter vision model to describe a screenshot."""
    try:
        from openai import OpenAI
    except ImportError:
        return ""
    api_key = env.get("OPENROUTER_API_KEY")
    if not api_key:
        return ""
    cfg = load_config()
    client = OpenAI(base_url="https://openrouter.ai/api/v1", api_key=api_key)
    import base64
    with open(image_path, "rb") as f:
        b64 = base64.b64encode(f.read()).decode()
    try:
        resp = client.chat.completions.create(
            model=cfg["vision_model"],
            messages=[{
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
                ],
            }],
            max_tokens=300,
        )
        return resp.choices[0].message.content.strip()
    except Exception as e:
        return f"(vision error: {e})"


def append_note(text):
    today = date.today().isoformat()
    note_path = NOTES_DIR / f"{today}.md"
    NOTES_DIR.mkdir(parents=True, exist_ok=True)
    with open(note_path, "a") as f:
        f.write(text + "\n\n")
    return note_path


def send_telegram(message, env, cfg):
    hermes = env.get("HERMES_PATH", "")
    target = cfg.get("telegram_target") or env.get("HERMES_TARGET", "")
    if hermes and target:
        try:
            subprocess.run([hermes, "send", "--to", target, message],
                           capture_output=True, text=True, timeout=30)
        except Exception:
            pass
    # macOS notification (silent)
    try:
        subprocess.run(["osascript", "-e",
                        f'display notification "{message[:120]}" with title "Float Todo Monitor"'],
                       capture_output=True, timeout=10)
    except Exception:
        pass


def morning_brief(env, cfg, state):
    today = date.today().isoformat()
    if state.get("last_morning") == today:
        return
    # gather yesterday's note
    from datetime import timedelta
    yesterday = (date.today() - timedelta(days=1)).isoformat()
    note_path = NOTES_DIR / f"{yesterday}.md"
    summary = ""
    if note_path.exists():
        summary = note_path.read_text()[:1500]
    # pending tasks
    todos_path = HOME / "Library" / "Application Support" / "floating-todo" / "todos.json"
    pending = []
    if todos_path.exists():
        try:
            todos = json.loads(todos_path.read_text())
            pending = [t["text"] for t in todos if not t.get("done")]
        except Exception:
            pass
    msg = f"Good morning! Here's your brief.\n\n"
    if summary:
        msg += f"Yesterday's activity:\n{summary}\n\n"
    if pending:
        msg += f"Pending tasks ({len(pending)}):\n" + "\n".join(f"- {t}" for t in pending[:10]) + "\n"
    send_telegram(msg, env, cfg)
    state["last_morning"] = today
    save_state(state)


def evening_brief(env, cfg, state):
    today = date.today().isoformat()
    if state.get("last_evening") == today:
        return
    note_path = NOTES_DIR / f"{today}.md"
    summary = ""
    if note_path.exists():
        summary = note_path.read_text()[:2000]
    msg = f"End of day summary:\n\n"
    if summary:
        msg += summary
    else:
        msg += "No activity recorded today."
    send_telegram(msg, env, cfg)
    state["last_evening"] = today
    save_state(state)


def main():
    cfg = load_config()
    env = load_env()
    ensure_dirs()
    state = load_state()

    if not cfg.get("enabled", True):
        print("monitor disabled in config")
        return

    print(f"Float Todo Monitor started. Screenshots every {cfg['screenshot_interval_sec']}s")

    last_screenshot = state.get("last_screenshot", 0)
    meeting_audio_active = False
    meeting_audio_start = 0
    meeting_audio_path = None

    while True:
        now = time.time()
        cfg = load_config()  # reload config each loop
        if not cfg.get("enabled", True):
            time.sleep(5)
            continue

        # Morning / evening briefs
        current_hour = datetime.now().hour
        if current_hour >= cfg["morning_brief_hour"] and state.get("last_morning") != date.today().isoformat():
            morning_brief(env, cfg, state)
        if current_hour >= cfg["evening_brief_hour"] and state.get("last_evening") != date.today().isoformat():
            evening_brief(env, cfg, state)

        # Screenshot capture
        if now - last_screenshot >= cfg["screenshot_interval_sec"]:
            path = take_screenshot()
            if path:
                last_screenshot = now
                state["last_screenshot"] = now
                save_state(state)
                # Vision analysis (async-ish, inline)
                desc = analyze_image(path, "Describe what the user is working on in this screenshot. Extract any tasks, meetings, or action items. Be concise.", env)
                if desc:
                    append_note(f"**{datetime.now().strftime('%H:%M')}** (screen) {desc}")
            # prune old screenshots if too many
            today_dir = SCREENSHOTS_DIR / date.today().isoformat()
            if today_dir.exists():
                files = sorted(today_dir.glob("*.png"))
                if len(files) > cfg["max_screenshots_per_day"]:
                    for f in files[:len(files) - cfg["max_screenshots_per_day"]]:
                        f.unlink()

        # Meeting detection + audio capture
        if is_meeting_active():
            if not meeting_audio_active:
                meeting_audio_active = True
                meeting_audio_start = now
                ts = datetime.now().strftime("%H%M%S")
                meeting_audio_path = AUDIO_DIR / f"meeting_{date.today().isoformat()}_{ts}.wav"
            # capture audio in chunks
            if meeting_audio_path and not meeting_audio_path.exists():
                capture_audio(cfg["audio_chunk_sec"], meeting_audio_path)
                # transcribe
                transcript = transcribe_audio(meeting_audio_path, cfg["whisper_model"])
                if transcript:
                    append_note(f"**{datetime.now().strftime('%H:%M')}** (meeting audio) {transcript[:2000]}")
                meeting_audio_path = None  # reset for next chunk
        else:
            meeting_audio_active = False
            meeting_audio_path = None

        time.sleep(5)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("monitor stopped")
