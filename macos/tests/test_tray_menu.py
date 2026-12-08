"""rebuild_menu UI logic tests (with a fake rumps injected).

Run: python3 macos/tests/test_tray_menu.py
"""
import importlib.util
import os
import sys
import tempfile
import types

RECORD = {"notified": [], "alerted": [], "quit": False}


class FakeSep:
    def title(self):
        return "SEP"


class FakeItem:
    def __init__(self, title, callback=None):
        self._title = title
        self.callback = callback
        self.sub = []
        self.disabled = False

    def title(self):
        return self._title

    def add(self, item):
        # rumps: add(None) → SeparatorMenuItem
        self.sub.append(FakeSep() if item is None else item)

    def set_callback(self, cb):
        self.callback = cb
        if cb is None:
            self.disabled = True


class FakeMenu(list):
    def clear(self):
        del self[:]

    def update(self, items):
        for it in items:
            self.append(it)


fake = types.ModuleType("rumps")
fake.MenuItem = FakeItem
fake.separator = object()


def _alert(t, m):
    RECORD["alerted"].append((t, m))


def _notification(t, s, m):
    RECORD["notified"].append((t, s, m))


def _quit():
    RECORD["quit"] = True


fake.alert = _alert
fake.notification = _notification
fake.quit_application = _quit


class FakeWindow:
    def __init__(self, *a, **k):
        raise AssertionError("prompt must not appear in tests")


fake.Window = FakeWindow


class FakeRumpsApp:
    def __init__(self, *a, **k):
        self.menu = FakeMenu()


fake.App = FakeRumpsApp
sys.modules["rumps"] = fake

TRAY_PY = os.path.join(os.path.dirname(__file__), "..", "tray.py")
_spec = importlib.util.spec_from_file_location("tray_ui", TRAY_PY)
tray = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tray)
tray.set_language("en")  # text checks below expect English (fixed regardless of the system language)

PASS, FAIL = [], []


def check(name, cond, extra=""):
    (PASS if cond else FAIL).append(name)
    print(("PASS " if cond else "FAIL ") + name + (" | " + str(extra) if extra and not cond else ""))


class FakeApp:
    def __init__(self):
        self.menu = FakeMenu()


tmp = tempfile.mkdtemp(prefix="agm-ui-")
tray._test_home = os.path.join(tmp, "home")
os.makedirs(tray._test_home)
tray.reset_alias_cache()

# Menu in the empty state
app = FakeApp()
tray.rebuild_menu(app)
top = [(i.title() if isinstance(i, FakeItem) else "SEP") for i in app.menu]
check(
    "top-level items",
    top == ["Switch Account", "Save Account", "Export Accounts...", "Import Accounts...", "Open Config File", "Reload Config",
            "Language", "SEP", "Quit"],
    top,
)
switch = app.menu[0]
check("empty notice", len(switch.sub) == 1 and switch.sub[0].title() == "No saved accounts", [s.title() for s in switch.sub])

# Language menu: Auto / Korean / English / Chinese, the current setting (en) is checked
lang_menu = app.menu[6]
check("language choices", [s.title() for s in lang_menu.sub] == ["Auto", "한국어", "English", "中文"],
      [s.title() for s in lang_menu.sub])
check("current language checked", [getattr(s, "state", 0) for s in lang_menu.sub] == [0, 0, 1, 0],
      [getattr(s, "state", 0) for s in lang_menu.sub])

# Changing the language rebuilds the menu in it right away (settings are saved in the sandbox home)
tray.APP = app
lang_menu.sub[3].callback(None)
top_zh = [(i.title() if isinstance(i, FakeItem) else "SEP") for i in app.menu]
check("menu rebuilt in Chinese", top_zh[0] == "切换账号" and top_zh[-1] == "退出" and top_zh[6] == "语言 / Language", top_zh)
check("language saved to settings file", os.path.isfile(tray.settings_file()), tray.settings_file())
tray.APP = None
tray.set_language("en")

# Build 2 profiles directly (token files written by hand)
import base64, json


def good(email):
    body = json.dumps({"token": {"access_token": "a", "refresh_token": "r"}})
    return "go-keyring-base64:" + base64.b64encode(body.encode()).decode()


for email in ("old@gmail.com", "new@gmail.com"):
    d = os.path.join(tray.profiles_dir(), email)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "keychain.txt"), "w") as f:
        f.write(good(email) + "\n")

from datetime import datetime, timedelta
tray.set_profile_last_used("old@gmail.com", datetime.now() - timedelta(days=3))
tray.set_profile_last_used("new@gmail.com", datetime.now() - timedelta(minutes=5))
tray.set_active_profile("new@gmail.com")

aliases = os.path.join(tmp, "aliases.json")
with open(aliases, "w", encoding="utf-8") as f:
    json.dump({"old@gmail.com": "会社", "new@gmail.com": "個人"}, f)
orig_alias = tray.aliases_file
tray.aliases_file = lambda: aliases
tray.reset_alias_cache()

app2 = FakeApp()
tray.rebuild_menu(app2)
sub = app2.menu[0].sub
titles = [s.title() if isinstance(s, FakeItem) else "SEP" for s in sub]
check("inactive first", titles[0].startswith("会社") and "3d ago" in titles[0], titles)
check("separator before current", titles[1] == "SEP", titles)
check("current marked", titles[2] == "✓ 個人 (in use)", titles)
check("current disabled", sub[2].disabled is True)
check("inactive clickable", sub[0].callback is not None and sub[0].disabled is False)

# Broken aliases -> error item shown
with open(aliases, "w", encoding="utf-8") as f:
    f.write("{broken")
tray.reset_alias_cache()
app3 = FakeApp()
tray.rebuild_menu(app3)
check("alias error shown", app3.menu[0].sub[0].title().startswith("Alias config error"), [s.title() for s in app3.menu[0].sub])

now = datetime.fromisoformat("2026-11-26T09:00:00+09:00")
quota = {
    "gemini-weekly": {"remainingPercent": 80, "resetAt": "2026-11-26T14:05:00Z"},
    "gemini-5h": {"remainingPercent": 0, "resetAt": "2026-11-26T02:12:00Z"},
}
summary = tray.cli_usage_summary(quota, "account-fixture", now=now)
check("quota list shows both reset countdowns",
      summary == "Weekly 80% (14h 5m left) · 5h 0% (2h 12m left)", summary)
check("under a minute remains", tray.quota_reset_text("2026-11-26T00:00:12Z", now=now) == "under 1m left")
check("passed reset is labeled",
      tray.quota_reset_text("2026-11-25T23:59:00Z", now=now) == "reset time passed")
check("missing or malformed reset is unknown",
      all(tray.quota_reset_text(value, now=now) == "reset time unknown" for value in (None, "unknown")))

tray.aliases_file = orig_alias
tray._test_home = None
print("\n%d passed, %d failed" % (len(PASS), len(FAIL)))
sys.exit(1 if FAIL else 0)
