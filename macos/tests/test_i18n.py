"""Tests for the macos/tray.py multilingual (ko/en/zh) tables (runs without rumps).

Run: python3 macos/tests/test_i18n.py
"""
import ast
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import tokenize

TRAY_PY = os.path.join(os.path.dirname(__file__), "..", "tray.py")
_spec = importlib.util.spec_from_file_location("tray_i18n", TRAY_PY)
tray = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tray)

PASS, FAIL = [], []


def check(name, cond, extra=""):
    (PASS if cond else FAIL).append(name)
    print(("PASS " if cond else "FAIL ") + name + (" | " + str(extra) if extra and not cond else ""))


tmp = tempfile.mkdtemp(prefix="agm-i18n-")
tray._test_home = os.path.join(tmp, "home")
os.makedirs(tray._test_home)

# 1. Every key exists in all 3 languages with the same placeholders
langs = ("ko", "en", "zh")
all_keys = set().union(*(tray.STRINGS[lang].keys() for lang in langs))
for lang in langs:
    missing = sorted(all_keys - set(tray.STRINGS[lang]))
    check("all %d keys present in %s" % (len(all_keys), lang), not missing, missing)
mismatch = []
for key in sorted(all_keys):
    sets = {lang: sorted(set(re.findall(r"\{\d+\}", tray.STRINGS[lang][key]))) for lang in langs}
    if len({tuple(v) for v in sets.values()}) != 1:
        mismatch.append((key, sets))
check("placeholders match across languages", not mismatch, mismatch)

# 2. Every t("key") used in code is defined
src = open(TRAY_PY, encoding="utf-8").read()
used = set(re.findall(r'\bt\(\s*"([A-Za-z0-9_.]+)"', src))
undefined = sorted(used - set(tray.STRINGS["en"]))
check("all %d keys used in tray.py are defined" % len(used), not undefined, undefined)

# 3. Format / fallback
tray.set_language("en")
check("format en", tray.t("switch.done", "a@b.com") == "Switched to 'a@b.com'", tray.t("switch.done", "a@b.com"))
tray.set_language("ko")
check("format ko", tray.t("time.hourMinAgo", 3, 5) == "3시간 5분 전", tray.t("time.hourMinAgo", 3, 5))
tray.set_language("zh")
check("format zh", tray.t("switch.done", "x") == "已切换到“x”", tray.t("switch.done", "x"))
check("braces in args are kept", tray.t("delete.confirm", "a{0}b") == "要删除配置文件“a{0}b”吗？", tray.t("delete.confirm", "a{0}b"))
check("unknown key falls back to key", tray.t("no.such.key") == "no.such.key")
saved = tray.STRINGS["zh"].pop("menu.exit")
try:
    check("missing zh key falls back to en", tray.t("menu.exit") == "Quit", tray.t("menu.exit"))
finally:
    tray.STRINGS["zh"]["menu.exit"] = saved

# 4. auto detection
for code, want in (("ko-KR", "ko"), ("ko", "ko"), ("zh-Hans-CN", "zh"), ("zh_TW.UTF-8", "zh"),
                   ("en-US", "en"), ("fr-FR", "en"), ("ja-JP", "en"), ("", "en")):
    got = tray.resolve_language("auto", code)
    check("auto with %r -> %s" % (code, want), got == want, got)
check("explicit preference wins", tray.resolve_language("zh", "ko-KR") == "zh")

# 5. Settings file (~/Library/Application Support/Antigravity/tray-settings.json in the sandbox home)
expected_path = os.path.join(tray._test_home, "Library", "Application Support", "Antigravity", "tray-settings.json")
check("settings path", tray.settings_file() == expected_path, tray.settings_file())
tray.load_language()
check("no settings file -> auto", tray.language_preference() == "auto")
os.makedirs(os.path.dirname(expected_path), exist_ok=True)
with open(expected_path, "w", encoding="utf-8") as f:
    json.dump({"other": 1}, f)
tray.set_language("zh", save=True)
with open(expected_path, encoding="utf-8") as f:
    doc = json.load(f)
check("saved language", doc.get("language") == "zh", doc)
check("other keys preserved", doc.get("other") == 1, doc)
tray.set_language("en")
tray.load_language()
check("load from file", tray.language_preference() == "zh" and tray.t("menu.exit") == "退出")
tray.set_language("bogus", save=True)
tray.load_language()
check("invalid preference -> auto", tray.language_preference() == "auto")
with open(expected_path, "w", encoding="utf-8") as f:
    f.write("{broken")
tray.load_language()
check("broken settings file -> auto", tray.language_preference() == "auto")

# 6. Hangul string literals: none outside docstrings, comments and the string tables
ALLOWED = set()  # no intentional exceptions
tree = ast.parse(src)
skip_lines = set()
for node in ast.walk(tree):
    body = getattr(node, "body", None)
    if isinstance(body, list) and body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant) \
            and isinstance(body[0].value.value, str):
        skip_lines.update(range(body[0].lineno, body[0].end_lineno + 1))  # docstring
    if isinstance(node, ast.Assign) and any(isinstance(tg, ast.Name) and tg.id in ("STRINGS", "LANGUAGE_NAMES") for tg in node.targets):
        skip_lines.update(range(node.lineno, node.end_lineno + 1))  # string table
hangul = re.compile("[\uac00-\ud7a3\u1100-\u11ff\u3131-\u318e]")
hits = []
for tok in tokenize.generate_tokens(io.StringIO(src).readline):
    if tok.type == tokenize.STRING and hangul.search(tok.string) and tok.start[0] not in skip_lines \
            and tok.string not in ALLOWED:
        hits.append("L%d: %s" % (tok.start[0], tok.string[:60]))
check("no Hangul string literals outside docstrings/table", not hits, hits)

tray._test_home = None
print("\n%d passed, %d failed" % (len(PASS), len(FAIL)))
sys.exit(1 if FAIL else 0)
