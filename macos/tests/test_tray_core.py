"""Tests for the core logic of macos/tray.py (runs without rumps, UI excluded).

Run: python3 macos/tests/test_tray_core.py
Runs the same way with a portable Python used for verification on Windows.
"""
import base64
import importlib.util
import json
import os
import sys
import tempfile

TRAY_PY = os.path.join(os.path.dirname(__file__), "..", "tray.py")
_spec = importlib.util.spec_from_file_location("tray", TRAY_PY)
tray = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tray)
tray.set_language("en")  # text checks below expect English (fixed regardless of the system language)

PASS = []
FAIL = []


def check(name, cond, extra=""):
    (PASS if cond else FAIL).append(name)
    print(("PASS " if cond else "FAIL ") + name + (" | " + str(extra) if extra and not cond else ""))


def make_jwt(email):
    def b64(d):
        return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
    return b64({"alg": "RS256"}) + "." + b64({"email": email}) + ".sig"


def good_token(email="a@gmail.com", flat=False, bare=False):
    body = {"access_token": "at-x", "refresh_token": "rt-x", "id_token": make_jwt(email)}
    if flat:
        text = json.dumps(body)
    else:
        text = json.dumps({"token": body, "auth_method": "consumer"})
    if bare:
        return text
    return "go-keyring-base64:" + base64.b64encode(text.encode()).decode()


class FakeHome:
    """Sandbox built from tray._test_home + monkeypatched run_security/run_cmd."""

    def __init__(self):
        self.tmp = tempfile.mkdtemp(prefix="agm-test-")
        self.home = os.path.join(self.tmp, "home")
        os.makedirs(self.home)
        tray._test_home = self.home
        self.keychain_values = {}  # (service, account) -> raw
        self.keychain_exists_calls = []
        self.files_written = {}
        self.cmds = []
        self._orig_security = tray.run_security
        self._orig_cmd = tray.run_cmd
        self._orig_find_bundle = tray.find_app_bundle
        self._orig_exists = tray.keychain_exists
        self._orig_aliases_file = tray.aliases_file
        tray.run_security = self.fake_security
        tray.run_cmd = self.fake_cmd
        tray.find_app_bundle = lambda: "/Applications/Antigravity.app"
        tray.keychain_exists = lambda: bool(self.keychain_values)
        tray.aliases_file = lambda: os.path.join(self.home, "aliases.json")
        tray.reset_alias_cache()

    class R:
        def __init__(self, rc=0, out="", err=""):
            self.returncode = rc
            self.stdout = out
            self.stderr = err

    def fake_security(self, args, input_text=None):
        self.cmds.append(["security"] + args)
        svc = args[args.index("-s") + 1] if "-s" in args else ""
        acc = args[args.index("-a") + 1] if "-a" in args else ""
        if "find-generic-password" in args:
            if "-w" in args:
                v = self.keychain_values.get((svc, acc))
                return self.R(0, v + "\n") if v is not None else self.R(1, "", "not found")
            return self.R(0 if (svc, acc) in self.keychain_values else 1)
        if "add-generic-password" in args:
            self.keychain_values[(svc, acc)] = (input_text or "").strip()
            return self.R(0)
        return self.R(0)

    def fake_cmd(self, argv, timeout=30):
        self.cmds.append(list(argv))
        if argv[0] == "pgrep":
            return self.R(1, "")  # Antigravity not running
        return self.R(0, "")

    def restore(self):
        tray.run_security = self._orig_security
        tray.run_cmd = self._orig_cmd
        tray.find_app_bundle = self._orig_find_bundle
        tray.keychain_exists = self._orig_exists
        tray.aliases_file = self._orig_aliases_file
        tray._test_home = None
        tray.reset_alias_cache()


def data_home(env):
    for d in tray.data_candidates():
        if d.startswith(env.home):
            return d
    raise AssertionError("no sandboxed candidate")


# 1. Token decoding/validation ---------------------------------------------
check("bare json token valid", tray.token_valid(good_token(bare=True)))
check("wrapped token valid", tray.token_valid(good_token()))
check("flat json valid", tray.token_valid(good_token(flat=True, bare=True)))
check("email from id_token", tray.token_email(good_token("me@gmail.com")) == "me@gmail.com")
check("email from id_token_email without id_token", tray.token_email(json.dumps({"auth_method": "consumer", "id_token_email": "new@gmail.com", "writer_id": "w1", "token": {"access_token": "at", "refresh_token": "rt"}})) == "new@gmail.com")
check("garbage invalid", not tray.token_valid("not-json-at-all"))
check("bad b64 invalid", not tray.token_valid("go-keyring-base64:!!!"))
check("empty invalid", not tray.token_valid(""))
check("no token keys invalid", not tray.token_valid(json.dumps({"foo": 1})))
check("expiry iso parsed", tray.token_expiry_ms(json.dumps({"token": {"expiry": "2030-01-02T03:04:05Z"}})) == 1893553445000)
check("expiry sec->ms", tray.token_expiry_ms(json.dumps({"token": {"expiry_timestamp": 1893596645}})) == 1893596645000)
check("expiry ms kept", tray.token_expiry_ms(json.dumps({"token": {"expiry_date": 1893596645000}})) == 1893596645000)
check("no expiry empty", tray.token_expiry_ms(good_token(bare=True)) == "")
bare_json = json.dumps({"token": {"refresh_token": "r", "access_token": "a"}})
encoded = tray.encode_keychain_value(bare_json)
check("encode wraps bare", encoded.startswith(tray.GO_KEYRING_PREFIX) and tray.decode_keychain_value(encoded) == bare_json)
check("encode keeps wrapped", tray.encode_keychain_value(encoded) == encoded)
check("encode strips bom", tray.decode_keychain_value(tray.encode_keychain_value("\ufeff" + bare_json)) == bare_json)
check(
    "notification banner option",
    tray.notification_presentation_options() & tray._UN_PRESENT_BANNER == tray._UN_PRESENT_BANNER,
)
env = FakeHome()
try:
    tray.write_keychain_secret(bare_json)
    stored = env.keychain_values[(tray.KEYCHAIN_SERVICE, tray.KEYCHAIN_ACCOUNT)]
    check("write stores wrapped once", stored == encoded, stored[:24])
    cmds = [c for c in env.cmds if c and c[0] == "security" and "find-generic-password" in c and "-w" in c]
    check("write does not read secret", cmds == [])
finally:
    env.restore()

# 2. aliases ---------------------------------------------------------------
env = FakeHome()
try:
    alias_path = env._orig_aliases_file()
    # Only check the path so the repo-root aliases.json is untouched; use a temporary file instead
    check("aliases points at repo root", alias_path.endswith("aliases.json") and "macos" not in alias_path)
    with open(os.path.join(env.tmp, "a.json"), "w", encoding="utf-8") as f:
        f.write('{"a@gmail.com": "会社", "b@gmail.com": "  "}')
    orig = tray.aliases_file
    tray.aliases_file = lambda: os.path.join(env.tmp, "a.json")
    tray.reset_alias_cache()
    check("alias lookup", tray.display_name("a@gmail.com") == "会社")
    check("blank alias ignored", tray.display_name("b@gmail.com") == "b@gmail.com")
    check("unknown passthrough", tray.display_name("z@gmail.com") == "z@gmail.com")
    tray.aliases_file = lambda: os.path.join(env.tmp, "broken.json")
    with open(os.path.join(env.tmp, "broken.json"), "w", encoding="utf-8") as f:
        f.write("{oops")
    tray.reset_alias_cache()
    check("broken json error surfaced", tray.alias_error() != "")
    check("broken json empty map", tray.display_name("a@gmail.com") == "a@gmail.com")
    tray.aliases_file = orig
finally:
    env.restore()

# 3. Save -> switch -> rollback ---------------------------------------------
env = FakeHome()
try:
    home = env.home
    primary = data_home(env)
    os.makedirs(os.path.join(primary, "User", "globalStorage"), exist_ok=True)
    with open(os.path.join(primary, "User", "note.txt"), "w") as f:
        f.write("original-user")
    env.keychain_values[("gemini", "antigravity")] = good_token("first@gmail.com")

    got = tray.save_current_account()
    check("save returns email", got == "first@gmail.com", got)
    check("save writes sidecar", os.path.isfile(os.path.join(tray.profiles_dir(), "first@gmail.com", "keychain.txt")))
    if os.name == "nt":
        # Windows chmod has no POSIX modes, so this is meaningful on macOS only
        print("SKIP sidecar 0600 (windows)")
        PASS.append("sidecar 0600 (skipped on win)")
    else:
        check("sidecar 0600", oct(os.stat(os.path.join(tray.profiles_dir(), "first@gmail.com", "keychain.txt")).st_mode & 0o777) == "0o600")
    check("save sets active", tray.get_active_profile() == "first@gmail.com")
    check("save copies user data", os.path.isfile(os.path.join(tray.profiles_dir(), "first@gmail.com", "note.txt")))
    # Check sidecar exclusion directly via copy_profile_data (saving creates last_used.txt normally)
    csrc = os.path.join(env.tmp, "csrc")
    cdst = os.path.join(env.tmp, "cdst")
    os.makedirs(csrc, exist_ok=True)
    for fn in ("note.txt", "keychain.txt", "credential.blob", "profile.json", "last_used.txt"):
        with open(os.path.join(csrc, fn), "w") as f:
            f.write(fn)
    tray.copy_profile_data(csrc, cdst)
    check("copy excludes sidecar", sorted(os.listdir(cdst)) == ["note.txt"], sorted(os.listdir(cdst)))
    again = tray.save_current_account()
    check("duplicate save ignored", again == tray.ALREADY_EXISTS, again)

    # Prepare a second account: change User and the keychain, then save
    with open(os.path.join(primary, "User", "note.txt"), "w") as f:
        f.write("second-user")
    env.keychain_values[("gemini", "antigravity")] = good_token("second@gmail.com")
    got2 = tray.save_current_account()
    check("second save", got2 == "second@gmail.com", got2)
    check("two profiles", len(tray.get_profiles()) == 2)

    # Switch to first
    tray.switch_profile("first@gmail.com")
    check("switch writes user", open(os.path.join(primary, "User", "note.txt")).read() == "original-user")
    check("switch writes keychain", tray.token_email(env.keychain_values[("gemini", "antigravity")]) == "first@gmail.com")
    check("switch sets active", tray.get_active_profile() == "first@gmail.com")
    check("no tmp leftover", not os.path.exists(os.path.join(primary, "User_switch_tmp")))
    wrote_agy = [c for c in env.cmds if c[:2] == ["open", "/Applications/Antigravity.app"]]
    check("relaunches app", len(wrote_agy) == 1, env.cmds)

    # ~/.gemini sync: check that files are created
    oauth = os.path.join(home, ".gemini", "oauth_creds.json")
    check("oauth_creds absent w/o .gemini", not os.path.exists(oauth))
    os.makedirs(os.path.join(home, ".gemini"), exist_ok=True)
    tray.switch_profile("second@gmail.com")
    check("agy token synced", os.path.isfile(os.path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")))
    check("oauth_creds synced", os.path.isfile(oauth))
    acc = json.load(open(os.path.join(home, ".gemini", "google_accounts.json")))
    check("accounts active updated", acc["active"] == "second@gmail.com", acc)
    check("accounts keeps old", "first@gmail.com" in acc["old"], acc)

    # Failure rollback: keychain write fails -> User restored
    def boom(raw):
        raise tray.TrayError("keychain down")
    orig_write = tray.write_keychain_secret
    tray.write_keychain_secret = boom
    before = open(os.path.join(primary, "User", "note.txt")).read()
    try:
        tray.switch_profile("first@gmail.com")
        check("failed switch raises", False)
    except tray.TrayError:
        check("failed switch raises", True)
    check("rollback restores user", open(os.path.join(primary, "User", "note.txt")).read() == before, before)
    check("rollback keeps active", tray.get_active_profile() == "second@gmail.com")
    check("rollback no tmp", not os.path.exists(os.path.join(primary, "User_switch_tmp")))
    tray.write_keychain_secret = orig_write

    # Missing profile / profile without a token
    try:
        tray.switch_profile("nope@gmail.com")
        check("missing profile raises", False)
    except tray.TrayError:
        check("missing profile raises", True)
    os.makedirs(os.path.join(tray.profiles_dir(), "empty@gmail.com"), exist_ok=True)
    try:
        tray.switch_profile("empty@gmail.com")
        check("tokenless profile raises", False)
    except tray.TrayError:
        check("tokenless profile raises", True)
finally:
    env.restore()

# 4. Time formatting ----------------------------------------------------------
from datetime import datetime, timedelta
now = datetime.now()
check("ago just now", tray.format_time_ago(now) == "just now")
check("ago minutes", tray.format_time_ago(now - timedelta(minutes=5)) == "5m ago")
check("ago hours", tray.format_time_ago(now - timedelta(hours=2, minutes=30)) == "2h 30m ago")
check("ago days", tray.format_time_ago(now - timedelta(days=3)) == "3d ago")
check("ago none", tray.format_time_ago(None) == "Unknown")

# 5. Export / Import ----------------------------------------------------------
import zipfile
env = FakeHome()
try:
    home = env.home
    primary = tray.primary_data_dir()
    os.makedirs(os.path.join(primary, "User"), exist_ok=True)
    with open(os.path.join(primary, "User", "setting.json"), "w") as f:
        f.write('{"theme": "dark"}')

    # Save 1 account
    env.keychain_values[(tray.KEYCHAIN_SERVICE, tray.KEYCHAIN_ACCOUNT)] = good_token("export_test@gmail.com")
    tray.save_current_account()

    # Run the export
    zip_path = os.path.join(home, "export.zip")
    count = tray.export_all_profiles(zip_path)
    check("export count matches", count == 1, count)
    check("export zip exists", os.path.isfile(zip_path))

    # Check the ZIP contents
    with zipfile.ZipFile(zip_path, "r") as zf:
        names = zf.namelist()
        check("export zip contains manifest", "manifest.json" in names, names)
        check("export zip contains aliases", "aliases.json" in names, names)
        check("export zip contains token.json", any(n.endswith("token.json") for n in names), names)
        check("export zip contains User file", any("setting.json" in n for n in names), names)

    # Import test on a clean environment
    env2 = FakeHome()
    try:
        home2 = env2.home
        check("new env empty initially", len(tray.get_profiles()) == 0)
        imported = tray.import_all_profiles(zip_path)
        check("import count matches", imported == 1, imported)
        profiles = tray.get_profiles()
        check("imported profile exists", len(profiles) == 1 and profiles[0]["name"] == "export_test@gmail.com", profiles)
        check("imported token valid", profiles[0]["token_ok"])
        
        # Check User files were restored (User data goes directly under the profile folder)
        imported_user_file = os.path.join(tray.profiles_dir(), "export_test@gmail.com", "setting.json")
        check("imported user data restored", os.path.isfile(imported_user_file))

        # Import test with a Windows-layout backup
        win_zip = os.path.join(home2, "win_export.zip")
        with zipfile.ZipFile(win_zip, "w") as zf:
            manifest_doc = {"version": 1, "source_platform": "windows", "accounts": ["from_win@gmail.com"]}
            zf.writestr("manifest.json", json.dumps(manifest_doc))
            zf.writestr("aliases.json", '{"from_win@gmail.com": "Windowsアカウント"}')
            zf.writestr("profiles/from_win@gmail.com/token.json", good_token("from_win@gmail.com", bare=True))
            zf.writestr("profiles/from_win@gmail.com/last_used.txt", datetime.now().isoformat())
            zf.writestr("profiles/from_win@gmail.com/User/keybindings.json", "[]")

        win_imported = tray.import_all_profiles(win_zip)
        check("win export imported", win_imported == 1, win_imported)
        win_profile = [p for p in tray.get_profiles() if p["name"] == "from_win@gmail.com"]
        check("win profile present", len(win_profile) == 1, win_profile)
        check("win alias applied", win_profile[0]["alias"] == "Windowsアカウント", win_profile[0]["alias"] if win_profile else "")
        check("win token valid", win_profile[0]["token_ok"])

        # Windows Compress-Archive writes backslash paths + a UTF-8 BOM.
        win_bs_zip = os.path.join(home2, "win_backslash.zip")
        with zipfile.ZipFile(win_bs_zip, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"version": 1, "source_platform": "windows"}))
            zf.writestr("aliases.json", '{"bom@gmail.com": "円記号"}')
            zf.writestr(
                "profiles\\bom@gmail.com\\token.json",
                "\ufeff" + good_token("bom@gmail.com", bare=True),
            )
            zf.writestr("profiles\\bom@gmail.com\\User\\settings.json", "{}")
        bs_imported = tray.import_all_profiles(win_bs_zip)
        check("backslash zip imported", bs_imported == 1, bs_imported)
        bs_profile = [p for p in tray.get_profiles() if p["name"] == "bom@gmail.com"]
        check("backslash profile present", len(bs_profile) == 1 and bs_profile[0]["token_ok"], bs_profile)
        # With existing accounts, check duplicates are skipped and only new accounts are added
        # home2 now has export_test@gmail.com, from_win@gmail.com and bom@gmail.com
        # Marker to confirm the existing bom@gmail.com settings.json is not modified
        bom_settings_path = os.path.join(tray.profiles_dir(), "bom@gmail.com", "settings.json")
        with open(bom_settings_path, "w", encoding="utf-8") as f:
            f.write('{"local_marker": "keep_me"}')

        # Build a backup zip with bom@gmail.com (existing) + brand_new@gmail.com (new)
        mix_zip = os.path.join(home2, "mix_export.zip")
        with zipfile.ZipFile(mix_zip, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"version": 1, "accounts": ["bom@gmail.com", "brand_new@gmail.com"]}))
            zf.writestr("aliases.json", json.dumps({"bom@gmail.com": "遠隔別名は上書き禁止", "brand_new@gmail.com": "新規アカウント別名"}))
            zf.writestr("profiles/bom@gmail.com/token.json", good_token("bom@gmail.com", bare=True))
            zf.writestr("profiles/bom@gmail.com/User/settings.json", '{"local_marker": "OVERWRITTEN"}')
            zf.writestr("profiles/brand_new@gmail.com/token.json", good_token("brand_new@gmail.com", bare=True))
            zf.writestr("profiles/brand_new@gmail.com/User/settings.json", '{"new": true}')

        mix_imported = tray.import_all_profiles(mix_zip)
        check("mix import return int matches added", mix_imported == 1, mix_imported)
        check("mix import added is 1", mix_imported.added == 1, mix_imported.added)
        check("mix import skipped is 1", mix_imported.skipped == 1, mix_imported.skipped)

        # Check the existing account data was kept, not overwritten
        with open(bom_settings_path, "r", encoding="utf-8") as f:
            bom_content = f.read()
        check("existing profile data preserved", "keep_me" in bom_content, bom_content)

        # Check the existing local alias is kept and only the new account's alias is added
        aliases_now = tray.read_aliases()
        check("existing alias preserved", aliases_now.get("bom@gmail.com") == "円記号", aliases_now.get("bom@gmail.com"))
        check("new alias added", aliases_now.get("brand_new@gmail.com") == "新規アカウント別名", aliases_now.get("brand_new@gmail.com"))

        # Check the new profile was registered
        new_prof = [p for p in tray.get_profiles() if p["name"] == "brand_new@gmail.com"]
        check("new profile created", len(new_prof) == 1 and new_prof[0]["token_ok"])

        # Importing again when everything exists: added=0, skipped=2
        reimport = tray.import_all_profiles(mix_zip)
        check("reimport added is 0", reimport == 0 and reimport.added == 0, reimport)
        check("reimport skipped is 2", reimport.skipped == 2, reimport.skipped)

        # With overwrite=True, existing ones are overwritten too
        overwrite_imported = tray.import_all_profiles(mix_zip, overwrite=True)
        check("overwrite import added is 2", overwrite_imported.added == 2, overwrite_imported.added)
        check("overwrite import skipped is 0", overwrite_imported.skipped == 0, overwrite_imported.skipped)
        with open(bom_settings_path, "r", encoding="utf-8") as f:
            bom_overwritten = f.read()
        check("overwrite replaced data", "OVERWRITTEN" in bom_overwritten, bom_overwritten)
    finally:
        env2.restore()
finally:
    env.restore()

print("\n%d passed, %d failed" % (len(PASS), len(FAIL)))
sys.exit(1 if FAIL else 0)
