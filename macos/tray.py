#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Antigravity account switcher menu bar app (macOS only, based on rumps).

How it works: click the menu bar icon > "Switch Account" > pick an account
      = quit Antigravity > replace User under ~/Library/Application Support/Antigravity
        (+ Antigravity IDE) with the saved profile + replace the login token in the
        login keychain (gemini/antigravity) with the profile token > relaunch
Note: the actual login token is in the macOS login keychain, not in the User folder.
      So saving/switching always handles the User folder and the keychain token together.
Menu: Switch Account (submenu) / Save Account / Open Config File / Reload Config / (separator) / Quit
Aliases: aliases.json in the repo root { "profileFolderName": "alias" } -- menu display names come only from here.
      (shared with the Windows tray.ps1)
Icon: macos/app-icon.png (rendered from google-logo.webp in the repo root)
Run: macos/AntigravityAccountTray.app (menu bar only, no Dock icon).
      install-startup.sh builds the app bundle and starts it with a LaunchAgent.
      Starting it directly with bin/python makes Python.app (rocket) appear in the Dock.

macOS specifics (differences from the Windows version):
- Token store: a generic password in the login keychain instead of Windows Credential Manager
  (service "gemini" / account "antigravity"). Writes change only the password value
  without swapping the item. Rewriting the whole item with security resets the ACL, and
  the keychain password prompt would reappear at every Antigravity sign-in.
  The value may be stored as is or wrapped as "go-keyring-base64:<b64>".
- Token shape: nested {"token": {"access_token":..,"refresh_token":..,"expiry":..}} or
  flat JSON. id_token is not required (the Windows version requires id_token).
- There can be two data folders: "Antigravity" (new) + "Antigravity IDE" (old).
  A switch replaces User in every folder that exists.
- A switch also updates the CLI/OAuth caches under ~/.gemini. The IDE reads the keychain but
  the agy CLI reads files, so without this the CLI would stay on the previous account:
    ~/.gemini/antigravity-cli/antigravity-oauth-token (the keychain payload as is)
    ~/.gemini/oauth_creds.json (+ google_accounts.json, updating the active email)
  Without ~/.gemini (CLI unused) nothing is touched. All best-effort.
"""

import base64
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime

try:
    import fcntl
except ImportError:  # e.g. Windows: only the single-instance lock is disabled
    fcntl = None

try:
    import rumps
except ImportError:  # In syntax-check/test environments, use only the core logic without UI
    rumps = None


APP_NAME = "Antigravity Account Switcher"
LOCK_NAME = "AntigravityAccountTray"
KEYCHAIN_SERVICE = "gemini"
KEYCHAIN_ACCOUNT = "antigravity"
GO_KEYRING_PREFIX = "go-keyring-base64:"
# keychain.txt / credential.blob (in case of Windows leftovers) /
# profile.json (old metadata leftover) / last_used.txt inside a profile folder are
# token copies/metadata rather than User data, so they are excluded from copy/switch (same as Windows)
SIDECAR_FILES = ("keychain.txt", "credential.blob", "profile.json", "last_used.txt", "token.json", "oauth_creds.json")
ALREADY_EXISTS = "ALREADY_EXISTS"
FORBIDDEN_NAME_CHARS = '\\/:*?"<>|'
GOOGLE_OAUTH_SCOPE = (
    "openid https://www.googleapis.com/auth/cloud-platform"
    " https://www.googleapis.com/auth/userinfo.email"
    " https://www.googleapis.com/auth/userinfo.profile"
    " https://www.googleapis.com/auth/cclog"
    " https://www.googleapis.com/auth/experimentsandconfigs"
    " https://www.googleapis.com/auth/aicode"
)
APP_BUNDLE_NAMES = ("Antigravity",)

# Test hook: when set, overrides the home directory (tests set tray._test_home = tmp).
_test_home = None
APP = None  # rumps app instance (set in main, used by the UI functions)
_lock_fd = None
# Menu bar icon position. A smaller value is closer to the clock (right side).
# The Hidden Bar divider is at about 455, so a smaller value keeps the icon on the visible side when collapsed.
STATUS_ITEM_AUTOSAVE = "AntigravityAccountTray"
STATUS_ITEM_POSITION = 380
# The default 18pt menu bar size reduced by 20%, 10% and 20% in turn.
# It is a template image, so it is drawn white on a dark menu bar.
MENU_BAR_ICON_PT = 18 * 0.8 * 0.9 * 0.8
_menubar_compat_installed = False
_automatic_quota = True

# --- UI strings (ko / en / zh) + language setting ---
# Lookup: t(key, *args) -- str.format with {0},{1}... Falls back from current language to en to the key.
# Language setting: ~/Library/Application Support/Antigravity/tray-settings.json {"language": "auto"|"ko"|"en"|"zh"}
# (Same rule as %APPDATA%\Antigravity\tray-settings.json on Windows. Not kept in the repo.)
LANGUAGES = ("ko", "en", "zh")
LANGUAGE_NAMES = (("ko", "한국어"), ("en", "English"), ("zh", "中文"))  # The menu always shows each language in its own script
# Info.plist CFBundleDisplayName -- the name shown in System Settings > Notifications, so it is not translated.
BUNDLE_DISPLAY_NAME = "Antigravity Account Switch"

STRINGS = {
    "ko": {
        "app.name": "Antigravity 계정 전환기",
        "app.title": "Antigravity 계정 전환",
        "common.save": "저장",
        "common.cancel": "취소",
        "err.tokenBase64": "로그인 토큰 형태가 올바르지 않습니다 (base64 오류)",
        "err.keychainNotFound": "로그인 토큰(키체인)을 찾을 수 없습니다. Antigravity에서 먼저 로그인하세요",
        "err.securityFramework": "Security 프레임워크를 열지 못했습니다",
        "err.keychainApi": "키체인 API를 찾지 못했습니다",
        "kc.canceled": "키체인 접근이 취소되었습니다",
        "kc.authFailed": "키체인 인증에 실패했습니다",
        "kc.notFound": "키체인 항목이 없습니다",
        "kc.interaction": "키체인 확인 창을 띄울 수 없습니다",
        "kc.other": "키체인 오류 ({0})",
        "err.keychainWrite": "키체인 토큰 쓰기 실패",
        "err.keychainWriteDetail": "키체인 토큰 쓰기 실패: {0}",
        "err.profileTokenResave": "프로필 토큰 형태가 올바르지 않습니다 (다시 저장하세요)",
        "err.aliasesNotObject": "aliases.json 최상위가 객체가 아닙니다",
        "time.unknown": "알 수 없음",
        "time.justNow": "방금 전",
        "time.minAgo": "{0}분 전",
        "time.hourAgo": "{0}시간 전",
        "time.hourMinAgo": "{0}시간 {1}분 전",
        "time.dayHourAgo": "{0}일 {1}시간 전",
        "time.dayAgo": "{0}일 전",
        "err.profileNotFound": "프로필을 찾을 수 없습니다: {0}",
        "err.profileNoToken": "프로필에 로그인 토큰이 없습니다: {0} (다시 저장하세요)",
        "err.appNotFound": "Antigravity 앱을 찾을 수 없습니다 (/Applications/Antigravity.app)",
        "err.profileTokenRead": "프로필 토큰을 읽지 못했습니다: {0}",
        "err.profileTokenInvalid": "프로필 토큰 형태가 올바르지 않습니다: {0} (다시 저장하세요)",
        "err.emailNoRumps": "이메일을 자동으로 확인하지 못했습니다 (rumps 필요)",
        "emailPrompt.msg": "토큰에서 계정 이메일을 확인하지 못했습니다.\n이 계정의 Gmail 주소를 입력하세요.",
        "err.saveCancelled": "계정 저장이 취소되었습니다",
        "err.userDataNotFound": "Antigravity 사용자 데이터를 찾을 수 없습니다",
        "err.keychainInvalid": "키체인에서 유효한 로그인 토큰을 읽지 못했습니다. Antigravity에서 다시 로그인하세요",
        "err.emailUnknown": "토큰에서 계정 이메일을 확인하지 못했습니다. Antigravity에서 다시 로그인하세요",
        "err.emailInvalidFolder": "이메일이 폴더 이름으로 쓸 수 없습니다: {0}",
        "err.noProfiles": "저장된 프로필이 없습니다",
        "err.noExport": "내보낼 저장된 계정이 없습니다",
        "err.backupNotFound": "백업 파일을 찾을 수 없습니다: {0}",
        "err.userNotifications": "UserNotifications 프레임워크를 열지 못했습니다",
        "notify.deniedHint": "시스템 설정 > 알림에서 '{0}'을 켜 주세요.",
        "notify.permTitle": "알림",
        "notify.permBody": "계정 전환 결과가 여기에 표시됩니다",
        "switch.switchingTitle": "전환 중...",
        "switch.switching": "'{0}' (으)로 전환 중...",
        "switch.failed": "전환 실패: {0}",
        "switch.doneTitle": "전환됨",
        "switch.done": "'{0}' (으)로 전환됨",
        "save.title": "계정 저장",
        "save.failed": "저장 실패: {0}",
        "save.exists": "이미 저장된 계정입니다 (무시됨)",
        "save.done": "'{0}' 저장됨",
        "config.openFailed": "설정 파일 열기 실패: {0}",
        "config.aliasSyntax": "aliases.json 문법 오류:\n{0}",
        "config.reloadTitle": "설정 리로드",
        "config.reloaded": "설정을 다시 읽었습니다",
        "config.reloadFailed": "설정 리로드 실패: {0}",
        "panel.exportTitle": "계정 백업 파일 내보내기",
        "panel.importTitle": "계정 백업 파일 불러오기",
        "panel.importPrompt": "불러오기",
        "err.savePanel": "저장 창을 열지 못했습니다: {0}",
        "err.openPanel": "파일 선택 창을 열지 못했습니다: {0}",
        "export.none": "내보낼 계정이 없습니다.",
        "export.title": "계정 내보내기",
        "export.done": "{0}개 프로필을 내보냈습니다",
        "export.failed": "내보내기 실패: {0}",
        "import.title": "계정 불러오기",
        "import.addedKeptNotify": "신규 {0}개 계정 추가 (기존 {1}개 유지)",
        "import.addedKeptAlert": "신규 {0}개 계정을 성공적으로 추가했습니다.\n(기존에 등록되어 있던 {1}개 계정은 안전하게 유지되었습니다.)\n\n이제 [계정 변경] 메뉴에서 바로 전환하여 사용하실 수 있습니다.",
        "import.addedNotify": "{0}개 계정을 불러왔습니다",
        "import.addedAlert": "{0}개 계정을 성공적으로 불러왔습니다.\n\n이제 [계정 변경] 메뉴에서 바로 전환하여 사용하실 수 있습니다.",
        "import.noneNewNotify": "추가할 신규 계정이 없습니다 (기존 {0}개 이미 존재)",
        "import.noneNewAlert": "백업 파일에 포함된 모든 계정({0}개)이 이미 등록되어 있어 변경된 내용이 없습니다.",
        "import.noValid": "불러올 수 있는 유효한 계정이 백업 파일에 없습니다.",
        "import.failed": "불러오기 실패: {0}",
        "err.cliRequest": "CLI 요청에 실패했습니다.",
        "quota.title": "실제 잔여 한도",
        "quota.none": "조회된 한도 정보가 없습니다.",
        "usage.title": "CLI 사용량",
        "usage.refreshed": "{0}/{1}개 계정의 한도를 갱신했습니다.",
        "reset.unknown": "초기화 시간 미확인",
        "reset.passed": "초기화 시각 지남",
        "reset.lt1m": "1분 미만 남음",
        "reset.hourMin": "{0}시간 {1}분 남음",
        "reset.min": "{0}분 남음",
        "reset.at": " (초기화 {0})",
        "quota.notChecked": "미조회",
        "cli.notRegistered": "CLI 미등록",
        "quota.weekly": "주간",
        "quota.5h": "5시간",
        "edit.name": "계정 이름",
        "edit.plan": "구독 플랜",
        "delete.title": "계정 삭제",
        "delete.confirm": "'{0}' 프로필을 삭제할까요?",
        "err.deleteInUse": "사용 중인 계정은 삭제할 수 없습니다.",
        "err.profilePath": "프로필 경로가 올바르지 않습니다.",
        "menu.cliDefault": "CLI 기본 계정",
        "menu.accounts": "계정 관리",
        "menu.usage": "사용량 보기",
        "menu.refreshNow": "지금 갱신",
        "menu.autoRefresh": "5분마다 자동 갱신",
        "menu.rename": "이름 변경...",
        "menu.changePlan": "구독 변경...",
        "menu.cliExclude": "CLI 사용 제외",
        "menu.cliInclude": "CLI 사용 허용",
        "menu.archiveCli": "CLI 등록 보관...",
        "archive.title": "CLI 등록 보관",
        "menu.deleteAccount": "계정 삭제...",
        "menu.rotation": "CLI 자동 전환 및 이어서 실행",
        "menu.currentJobs": "현재 CLI 작업 {0}개",
        "jobs.title": "CLI/MCP 작업",
        "jobs.none": "기록된 작업이 없습니다.",
        "menu.tools": "설정 / 백업",
        "menu.relogin": "CLI 기본 계정 다시 로그인",
        "menu.refreshList": "계정 목록 새로고침",
        "menu.openAliases": "별칭 설정 파일 열기",
        "menu.openSubs": "구독 설정 파일 열기",
        "menu.export": "계정 내보내기...",
        "menu.import": "계정 불러오기...",
        "menu.jobs": "CLI/MCP 작업 상태...",
        "menu.change": "계정 변경",
        "menu.aliasError": "별칭 설정 오류: aliases.json 문법 확인",
        "menu.noSaved": "저장된 계정 없음",
        "menu.tokenError": "토큰 오류",
        "menu.inUse": "사용중",
        "menu.switch": "계정 전환",
        "menu.loginCheck": "로그인 확인 필요",
        "menu.addIncognito": "새 계정 추가 (시크릿 창)...",
        "menu.saveCurrent": "현재 계정 저장",
        "menu.exit": "종료",
        "menu.save": "계정 저장",
        "menu.openConfig": "설정 파일 열기",
        "menu.reload": "설정 리로드",
        "menu.language": "언어 / Language",
        "lang.auto": "자동 (Auto)",
        "main.needRumps": "rumps 가 필요합니다: macos/.venv 를 만들고 requirements.txt 를 설치하세요.",
        "main.macOnly": "이 앱은 macOS 전용입니다.",
        "main.alreadyRunning": "Antigravity 계정 전환기가 이미 메뉴 막대에서 실행 중입니다.\n화면 우상단 메뉴 막대를 확인해 주세요.",
    },
    "en": {
        "app.name": "Antigravity Account Switcher",
        "app.title": "Antigravity Account Switch",
        "common.save": "Save",
        "common.cancel": "Cancel",
        "err.tokenBase64": "Login token has an invalid format (base64 error)",
        "err.keychainNotFound": "Login token (keychain) not found. Sign in to Antigravity first",
        "err.securityFramework": "Could not open the Security framework",
        "err.keychainApi": "Keychain API not found",
        "kc.canceled": "Keychain access was cancelled",
        "kc.authFailed": "Keychain authentication failed",
        "kc.notFound": "Keychain item not found",
        "kc.interaction": "Cannot show the keychain prompt",
        "kc.other": "Keychain error ({0})",
        "err.keychainWrite": "Failed to write the keychain token",
        "err.keychainWriteDetail": "Failed to write the keychain token: {0}",
        "err.profileTokenResave": "Profile token has an invalid format (save it again)",
        "err.aliasesNotObject": "aliases.json top level is not an object",
        "time.unknown": "Unknown",
        "time.justNow": "just now",
        "time.minAgo": "{0}m ago",
        "time.hourAgo": "{0}h ago",
        "time.hourMinAgo": "{0}h {1}m ago",
        "time.dayHourAgo": "{0}d {1}h ago",
        "time.dayAgo": "{0}d ago",
        "err.profileNotFound": "Profile not found: {0}",
        "err.profileNoToken": "Profile has no login token: {0} (save it again)",
        "err.appNotFound": "Antigravity app not found (/Applications/Antigravity.app)",
        "err.profileTokenRead": "Could not read the profile token: {0}",
        "err.profileTokenInvalid": "Profile token has an invalid format: {0} (save it again)",
        "err.emailNoRumps": "Could not determine the email automatically (rumps required)",
        "emailPrompt.msg": "Could not determine the account email from the token.\nEnter this account's Gmail address.",
        "err.saveCancelled": "Account save was cancelled",
        "err.userDataNotFound": "Antigravity user data not found",
        "err.keychainInvalid": "Could not read a valid login token from the keychain. Sign in to Antigravity again",
        "err.emailUnknown": "Could not determine the account email from the token. Sign in to Antigravity again",
        "err.emailInvalidFolder": "Email cannot be used as a folder name: {0}",
        "err.noProfiles": "No saved profiles",
        "err.noExport": "No saved accounts to export",
        "err.backupNotFound": "Backup file not found: {0}",
        "err.userNotifications": "Could not open the UserNotifications framework",
        "notify.deniedHint": "Turn on notifications for '{0}' in System Settings > Notifications.",
        "notify.permTitle": "Notifications",
        "notify.permBody": "Account switch results will appear here",
        "switch.switchingTitle": "Switching...",
        "switch.switching": "Switching to '{0}'...",
        "switch.failed": "Switch failed: {0}",
        "switch.doneTitle": "Switched",
        "switch.done": "Switched to '{0}'",
        "save.title": "Save Account",
        "save.failed": "Save failed: {0}",
        "save.exists": "Account is already saved (ignored)",
        "save.done": "Saved '{0}'",
        "config.openFailed": "Failed to open the config file: {0}",
        "config.aliasSyntax": "aliases.json syntax error:\n{0}",
        "config.reloadTitle": "Reload Config",
        "config.reloaded": "Config reloaded",
        "config.reloadFailed": "Config reload failed: {0}",
        "panel.exportTitle": "Export Account Backup",
        "panel.importTitle": "Import Account Backup",
        "panel.importPrompt": "Import",
        "err.savePanel": "Could not open the save dialog: {0}",
        "err.openPanel": "Could not open the file dialog: {0}",
        "export.none": "No accounts to export.",
        "export.title": "Export Accounts",
        "export.done": "Exported {0} profile(s)",
        "export.failed": "Export failed: {0}",
        "import.title": "Import Accounts",
        "import.addedKeptNotify": "Added {0} new account(s) ({1} existing kept)",
        "import.addedKeptAlert": "Added {0} new account(s).\n({1} already registered account(s) were kept unchanged.)\n\nYou can switch to them from the [Switch Account] menu now.",
        "import.addedNotify": "Imported {0} account(s)",
        "import.addedAlert": "Imported {0} account(s).\n\nYou can switch to them from the [Switch Account] menu now.",
        "import.noneNewNotify": "No new accounts to add ({0} already exist)",
        "import.noneNewAlert": "All {0} account(s) in the backup are already registered; nothing changed.",
        "import.noValid": "The backup file contains no valid accounts to import.",
        "import.failed": "Import failed: {0}",
        "err.cliRequest": "CLI request failed.",
        "quota.title": "Actual Remaining Quota",
        "quota.none": "No quota information found.",
        "usage.title": "CLI Usage",
        "usage.refreshed": "Refreshed quota for {0}/{1} account(s).",
        "reset.unknown": "reset time unknown",
        "reset.passed": "reset time passed",
        "reset.lt1m": "under 1m left",
        "reset.hourMin": "{0}h {1}m left",
        "reset.min": "{0}m left",
        "reset.at": " (resets {0})",
        "quota.notChecked": "not checked",
        "cli.notRegistered": "CLI not registered",
        "quota.weekly": "Weekly",
        "quota.5h": "5h",
        "edit.name": "Account name",
        "edit.plan": "Subscription plan",
        "delete.title": "Delete Account",
        "delete.confirm": "Delete the profile '{0}'?",
        "err.deleteInUse": "An account in use cannot be deleted.",
        "err.profilePath": "Invalid profile path.",
        "menu.cliDefault": "CLI Default Account",
        "menu.accounts": "Manage Accounts",
        "menu.usage": "View Usage",
        "menu.refreshNow": "Refresh Now",
        "menu.autoRefresh": "Auto refresh every 5 min",
        "menu.rename": "Rename...",
        "menu.changePlan": "Change Plan...",
        "menu.cliExclude": "Exclude from CLI",
        "menu.cliInclude": "Allow for CLI",
        "menu.archiveCli": "Archive CLI Registration...",
        "archive.title": "Archive CLI Registration",
        "menu.deleteAccount": "Delete Account...",
        "menu.rotation": "CLI auto-switch and resume",
        "menu.currentJobs": "Current CLI jobs: {0}",
        "jobs.title": "CLI/MCP Jobs",
        "jobs.none": "No recorded jobs.",
        "menu.tools": "Settings / Backup",
        "menu.relogin": "Sign In Again (CLI default account)",
        "menu.refreshList": "Refresh Account List",
        "menu.openAliases": "Open Alias Config File",
        "menu.openSubs": "Open Plan Config File",
        "menu.export": "Export Accounts...",
        "menu.import": "Import Accounts...",
        "menu.jobs": "CLI/MCP Job Status...",
        "menu.change": "Switch Account",
        "menu.aliasError": "Alias config error: check aliases.json syntax",
        "menu.noSaved": "No saved accounts",
        "menu.tokenError": "token error",
        "menu.inUse": "in use",
        "menu.switch": "Switch Account",
        "menu.loginCheck": "check sign-in",
        "menu.addIncognito": "Add Account (Incognito)...",
        "menu.saveCurrent": "Save Current Account",
        "menu.exit": "Quit",
        "menu.save": "Save Account",
        "menu.openConfig": "Open Config File",
        "menu.reload": "Reload Config",
        "menu.language": "Language",
        "lang.auto": "Auto",
        "main.needRumps": "rumps is required: create macos/.venv and install requirements.txt.",
        "main.macOnly": "This app runs on macOS only.",
        "main.alreadyRunning": "Antigravity Account Switcher is already running in the menu bar.\nCheck the menu bar at the top right of the screen.",
    },
    "zh": {
        "app.name": "Antigravity 账号切换器",
        "app.title": "Antigravity 账号切换",
        "common.save": "保存",
        "common.cancel": "取消",
        "err.tokenBase64": "登录令牌格式无效（base64 错误）",
        "err.keychainNotFound": "找不到登录令牌（钥匙串）。请先在 Antigravity 中登录",
        "err.securityFramework": "无法打开 Security 框架",
        "err.keychainApi": "找不到钥匙串 API",
        "kc.canceled": "已取消钥匙串访问",
        "kc.authFailed": "钥匙串认证失败",
        "kc.notFound": "找不到钥匙串项目",
        "kc.interaction": "无法显示钥匙串确认窗口",
        "kc.other": "钥匙串错误（{0}）",
        "err.keychainWrite": "写入钥匙串令牌失败",
        "err.keychainWriteDetail": "写入钥匙串令牌失败：{0}",
        "err.profileTokenResave": "配置文件令牌格式无效（请重新保存）",
        "err.aliasesNotObject": "aliases.json 顶层不是对象",
        "time.unknown": "未知",
        "time.justNow": "刚刚",
        "time.minAgo": "{0}分钟前",
        "time.hourAgo": "{0}小时前",
        "time.hourMinAgo": "{0}小时{1}分钟前",
        "time.dayHourAgo": "{0}天{1}小时前",
        "time.dayAgo": "{0}天前",
        "err.profileNotFound": "找不到配置文件：{0}",
        "err.profileNoToken": "配置文件中没有登录令牌：{0}（请重新保存）",
        "err.appNotFound": "找不到 Antigravity 应用（/Applications/Antigravity.app）",
        "err.profileTokenRead": "无法读取配置文件令牌：{0}",
        "err.profileTokenInvalid": "配置文件令牌格式无效：{0}（请重新保存）",
        "err.emailNoRumps": "无法自动确认邮箱（需要 rumps）",
        "emailPrompt.msg": "无法从令牌中确认账号邮箱。\n请输入此账号的 Gmail 地址。",
        "err.saveCancelled": "已取消保存账号",
        "err.userDataNotFound": "找不到 Antigravity 用户数据",
        "err.keychainInvalid": "无法从钥匙串读取有效的登录令牌。请在 Antigravity 中重新登录",
        "err.emailUnknown": "无法从令牌中确认账号邮箱。请在 Antigravity 中重新登录",
        "err.emailInvalidFolder": "该邮箱不能用作文件夹名：{0}",
        "err.noProfiles": "没有已保存的配置文件",
        "err.noExport": "没有可导出的已保存账号",
        "err.backupNotFound": "找不到备份文件：{0}",
        "err.userNotifications": "无法打开 UserNotifications 框架",
        "notify.deniedHint": "请在“系统设置 > 通知”中开启“{0}”的通知。",
        "notify.permTitle": "通知",
        "notify.permBody": "账号切换结果将显示在这里",
        "switch.switchingTitle": "正在切换...",
        "switch.switching": "正在切换到“{0}”...",
        "switch.failed": "切换失败：{0}",
        "switch.doneTitle": "已切换",
        "switch.done": "已切换到“{0}”",
        "save.title": "保存账号",
        "save.failed": "保存失败：{0}",
        "save.exists": "账号已保存（已忽略）",
        "save.done": "已保存“{0}”",
        "config.openFailed": "打开配置文件失败：{0}",
        "config.aliasSyntax": "aliases.json 语法错误：\n{0}",
        "config.reloadTitle": "重新加载配置",
        "config.reloaded": "已重新读取配置",
        "config.reloadFailed": "重新加载配置失败：{0}",
        "panel.exportTitle": "导出账号备份文件",
        "panel.importTitle": "导入账号备份文件",
        "panel.importPrompt": "导入",
        "err.savePanel": "无法打开保存窗口：{0}",
        "err.openPanel": "无法打开文件选择窗口：{0}",
        "export.none": "没有可导出的账号。",
        "export.title": "导出账号",
        "export.done": "已导出 {0} 个配置文件",
        "export.failed": "导出失败：{0}",
        "import.title": "导入账号",
        "import.addedKeptNotify": "新增 {0} 个账号（保留现有 {1} 个）",
        "import.addedKeptAlert": "已成功新增 {0} 个账号。\n（已注册的 {1} 个账号保持不变。）\n\n现在可以在 [切换账号] 菜单中直接切换使用。",
        "import.addedNotify": "已导入 {0} 个账号",
        "import.addedAlert": "已成功导入 {0} 个账号。\n\n现在可以在 [切换账号] 菜单中直接切换使用。",
        "import.noneNewNotify": "没有可新增的账号（已存在 {0} 个）",
        "import.noneNewAlert": "备份文件中的所有账号（{0} 个）均已注册，没有任何变更。",
        "import.noValid": "备份文件中没有可导入的有效账号。",
        "import.failed": "导入失败：{0}",
        "err.cliRequest": "CLI 请求失败。",
        "quota.title": "实际剩余额度",
        "quota.none": "没有查询到额度信息。",
        "usage.title": "CLI 用量",
        "usage.refreshed": "已刷新 {0}/{1} 个账号的额度。",
        "reset.unknown": "重置时间未知",
        "reset.passed": "已过重置时间",
        "reset.lt1m": "剩余不到1分钟",
        "reset.hourMin": "剩余{0}小时{1}分钟",
        "reset.min": "剩余{0}分钟",
        "reset.at": "（{0} 重置）",
        "quota.notChecked": "未查询",
        "cli.notRegistered": "CLI 未注册",
        "quota.weekly": "每周",
        "quota.5h": "5小时",
        "edit.name": "账号名称",
        "edit.plan": "订阅方案",
        "delete.title": "删除账号",
        "delete.confirm": "要删除配置文件“{0}”吗？",
        "err.deleteInUse": "无法删除正在使用的账号。",
        "err.profilePath": "配置文件路径无效。",
        "menu.cliDefault": "CLI 默认账号",
        "menu.accounts": "账号管理",
        "menu.usage": "查看用量",
        "menu.refreshNow": "立即刷新",
        "menu.autoRefresh": "每5分钟自动刷新",
        "menu.rename": "重命名...",
        "menu.changePlan": "更改订阅...",
        "menu.cliExclude": "从 CLI 排除",
        "menu.cliInclude": "允许 CLI 使用",
        "menu.archiveCli": "归档 CLI 注册...",
        "archive.title": "归档 CLI 注册",
        "menu.deleteAccount": "删除账号...",
        "menu.rotation": "CLI 自动切换并继续执行",
        "menu.currentJobs": "当前 CLI 任务 {0} 个",
        "jobs.title": "CLI/MCP 任务",
        "jobs.none": "没有记录的任务。",
        "menu.tools": "设置 / 备份",
        "menu.relogin": "重新登录 CLI 默认账号",
        "menu.refreshList": "刷新账号列表",
        "menu.openAliases": "打开别名配置文件",
        "menu.openSubs": "打开订阅配置文件",
        "menu.export": "导出账号...",
        "menu.import": "导入账号...",
        "menu.jobs": "CLI/MCP 任务状态...",
        "menu.change": "切换账号",
        "menu.aliasError": "别名配置错误：请检查 aliases.json 语法",
        "menu.noSaved": "没有已保存的账号",
        "menu.tokenError": "令牌错误",
        "menu.inUse": "使用中",
        "menu.switch": "切换账号",
        "menu.loginCheck": "需确认登录",
        "menu.addIncognito": "添加账号（无痕窗口）...",
        "menu.saveCurrent": "保存当前账号",
        "menu.exit": "退出",
        "menu.save": "保存账号",
        "menu.openConfig": "打开配置文件",
        "menu.reload": "重新加载配置",
        "menu.language": "语言 / Language",
        "lang.auto": "自动 (Auto)",
        "main.needRumps": "需要 rumps：请创建 macos/.venv 并安装 requirements.txt。",
        "main.macOnly": "此应用仅支持 macOS。",
        "main.alreadyRunning": "Antigravity 账号切换器已在菜单栏中运行。\n请查看屏幕右上角的菜单栏。",
    },
}

_lang_pref = None  # "auto" | "ko" | "en" | "zh" (None = settings file not read yet)
_lang = None       # language actually in use


def settings_file():
    return os.path.join(data_candidates()[0], "tray-settings.json")


def _read_settings():
    try:
        with open(settings_file(), "r", encoding="utf-8-sig") as f:
            doc = json.load(f)
        return doc if isinstance(doc, dict) else {}
    except (OSError, ValueError):
        return {}


def system_language_code():
    """macOS UI language (first preferred language in System Settings > Language & Region)."""
    try:
        from Foundation import NSLocale

        langs = NSLocale.preferredLanguages()
        if langs:
            return str(langs[0])
    except Exception:
        pass
    for var in ("LC_ALL", "LC_MESSAGES", "LANG"):
        if os.environ.get(var):
            return os.environ[var]
    return ""


def resolve_language(pref, system_code=None):
    """For auto, pick from the UI language: ko->ko, zh*->zh, otherwise en."""
    if pref in LANGUAGES:
        return pref
    code = (system_language_code() if system_code is None else system_code).lower().replace("_", "-")
    if code.startswith("ko"):
        return "ko"
    if code.startswith("zh"):
        return "zh"
    return "en"


def set_language(pref, save=False):
    global _lang_pref, _lang
    if pref not in ("auto",) + LANGUAGES:
        pref = "auto"
    _lang_pref = pref
    _lang = resolve_language(pref)
    if save:
        data = _read_settings()
        data["language"] = pref
        os.makedirs(os.path.dirname(settings_file()), exist_ok=True)
        atomic_write_text(settings_file(), json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def load_language():
    set_language(str(_read_settings().get("language") or "auto").lower())


def language_preference():
    if _lang_pref is None:
        load_language()
    return _lang_pref


def t(key, *args):
    if _lang is None:
        load_language()
    text = STRINGS.get(_lang, {}).get(key)
    if text is None:
        text = STRINGS["en"].get(key, key)
    if args:
        try:
            return text.format(*args)
        except (IndexError, KeyError, ValueError):
            return text
    return text


def _language_cb(pref):
    def cb(_sender):
        try:
            set_language(pref, save=True)
        except Exception as e:
            alert_error(str(e))
            return
        if APP is not None:
            rebuild_menu(APP)

    return cb


def language_menu():
    """Language submenu: Auto / Korean / English / Chinese (the current choice is checked)."""
    menu = rumps.MenuItem(t("menu.language"))
    current = language_preference()
    for pref, label in (("auto", t("lang.auto")),) + LANGUAGE_NAMES:
        item = rumps.MenuItem(label, callback=_language_cb(pref))
        item.state = 1 if pref == current else 0
        menu.add(item)
    return menu



class TrayError(Exception):
    """An error that can be shown to the user as is (never contains token values)."""


# --- Paths ---
def home_dir():
    return _test_home or os.path.expanduser("~")


def macos_dir():
    return os.path.dirname(os.path.abspath(__file__))


def repo_root():
    return os.path.dirname(macos_dir())


def data_candidates():
    base = os.path.join(home_dir(), "Library", "Application Support")
    return [os.path.join(base, "Antigravity"), os.path.join(base, "Antigravity IDE")]


def existing_data_dirs():
    found = [d for d in data_candidates() if os.path.isdir(d)]
    return found or [data_candidates()[0]]


def _has_state_db(data_dir):
    return os.path.isfile(os.path.join(data_dir, "User", "globalStorage", "state.vscdb"))


def primary_data_dir():
    """Base folder for saving snapshots: prefer the one that has state.vscdb."""
    for d in data_candidates():
        if _has_state_db(d):
            return d
    found = [d for d in data_candidates() if os.path.isdir(d)]
    return found[0] if found else data_candidates()[0]


def profiles_dir():
    # The profile store is fixed in the first candidate (Antigravity) -- a deterministic location
    return os.path.join(data_candidates()[0], "Profiles")


def active_file():
    return os.path.join(data_candidates()[0], "active_profile.txt")


def aliases_file():
    # Config file shared with the Windows tray.ps1 (repo root)
    return os.path.join(repo_root(), "aliases.json")


def icon_path():
    return os.path.join(macos_dir(), "app-icon.png")


def gemini_dir():
    return os.path.join(home_dir(), ".gemini")


def find_app_bundle():
    for base in ("/Applications", os.path.join(home_dir(), "Applications")):
        for name in APP_BUNDLE_NAMES:
            p = os.path.join(base, name + ".app")
            if os.path.isdir(p):
                return p
    return None


# --- External commands (replaced by monkeypatch in tests) ---
def run_security(args, input_text=None):
    return subprocess.run(
        ["/usr/bin/security"] + args,
        input=input_text,
        capture_output=True,
        text=True,
        timeout=30,
    )


def run_cmd(argv, timeout=30):
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout)


# --- Keychain token read/write (values stay in memory only; never plaintext on disk) ---
def decode_keychain_value(raw):
    """Strip the go-keyring-base64 wrapper and return the text to parse. The raw value is kept as is."""
    text = (raw or "").strip()
    if text.startswith(GO_KEYRING_PREFIX):
        try:
            text = base64.b64decode(text[len(GO_KEYRING_PREFIX):].strip()).decode("utf-8").strip()
        except Exception:
            raise TrayError(t("err.tokenBase64"))
    return text


def encode_keychain_value(raw):
    """The stored form Antigravity (go-keyring) expects. An already wrapped value is not wrapped again."""
    text = (raw or "").strip().lstrip("\ufeff")
    if text.startswith(GO_KEYRING_PREFIX):
        return text
    return GO_KEYRING_PREFIX + base64.b64encode(text.encode("utf-8")).decode("ascii")


def read_keychain_secret():
    cp = run_security(
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"]
    )
    if cp.returncode != 0:
        raise TrayError(t("err.keychainNotFound"))
    return cp.stdout.strip()


def keychain_exists():
    # Reads attributes only, so no prompt appears even with a strict ACL
    cp = run_security(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT])
    return cp.returncode == 0


_ERR_SEC_USER_CANCELED = -128
_ERR_SEC_AUTH_FAILED = -25293
_ERR_SEC_ITEM_NOT_FOUND = -25300
_ERR_SEC_INTERACTION_NOT_ALLOWED = -25308
_security_item_fns_cache = None


def _security_item_fns():
    global _security_item_fns_cache
    if _security_item_fns_cache:
        return _security_item_fns_cache
    import objc
    from Foundation import NSBundle

    bundle = NSBundle.bundleWithPath_("/System/Library/Frameworks/Security.framework")
    if bundle is None or not bundle.load():
        raise TrayError(t("err.securityFramework"))
    fns = {}
    objc.loadBundleFunctions(
        bundle,
        fns,
        [
            ("SecItemUpdate", b"i@@"),
            ("SecItemAdd", b"i@o^@"),
            ("SecTrustedApplicationCreateFromPath", b"i*o^@"),
            ("SecAccessCreate", b"i@@o^@"),
        ],
    )
    if "SecItemUpdate" not in fns or "SecItemAdd" not in fns:
        raise TrayError(t("err.keychainApi"))
    _security_item_fns_cache = fns
    return fns


def _keychain_query():
    return {
        "class": "genp",
        "svce": KEYCHAIN_SERVICE,
        "acct": KEYCHAIN_ACCOUNT,
    }


def _sec_status_message(status):
    messages = {
        _ERR_SEC_USER_CANCELED: t("kc.canceled"),
        _ERR_SEC_AUTH_FAILED: t("kc.authFailed"),
        _ERR_SEC_ITEM_NOT_FOUND: t("kc.notFound"),
        _ERR_SEC_INTERACTION_NOT_ALLOWED: t("kc.interaction"),
    }
    return messages.get(status, t("kc.other", status))


def _activate_for_keychain_prompt():
    try:
        from AppKit import NSApplication

        NSApplication.sharedApplication().activateIgnoringOtherApps_(True)
    except Exception:
        pass


def _trusted_access_for_new_item():
    """Used only when the item does not exist. Pre-adding Antigravity to the ACL avoids a second sign-in prompt."""
    fns = _security_item_fns()
    if "SecTrustedApplicationCreateFromPath" not in fns or "SecAccessCreate" not in fns:
        return None
    paths = []
    app = find_app_bundle()
    if app:
        paths.append(app)
    exe = os.path.realpath(sys.executable or "")
    if exe and exe not in paths:
        paths.append(exe)
    apps = []
    for path in paths:
        status, ref = fns["SecTrustedApplicationCreateFromPath"](path.encode("utf-8"), None)
        if status == 0 and ref is not None:
            apps.append(ref)
    if not apps:
        return None
    status, access = fns["SecAccessCreate"](KEYCHAIN_SERVICE, apps, None)
    if status != 0 or access is None:
        return None
    return access


def _secitem_upsert(stored):
    """Update only the password bytes. Deleting the item resets the ACL and prompts for the password at every sign-in."""
    from Foundation import NSData

    fns = _security_item_fns()
    payload = stored.encode("utf-8")
    data = NSData.dataWithBytes_length_(payload, len(payload))
    query = _keychain_query()
    status = int(fns["SecItemUpdate"](query, {"v_Data": data}))
    if status == _ERR_SEC_INTERACTION_NOT_ALLOWED:
        _activate_for_keychain_prompt()
        status = int(fns["SecItemUpdate"](query, {"v_Data": data}))
    if status != _ERR_SEC_ITEM_NOT_FOUND:
        return status
    item = _keychain_query()
    item["v_Data"] = data
    access = _trusted_access_for_new_item()
    if access is not None:
        item["acls"] = access
    added, _result = fns["SecItemAdd"](item, None)
    return int(added)


def _write_keychain_via_security(stored):
    # Test stand-in. The real app does not use security -U (recreating the item drops the ACL).
    args = ["add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT]
    if not keychain_exists():
        args.append("-A")
    args += ["-U", "-w"]
    cp = run_security(args, input_text=stored + "\n")
    if cp.returncode != 0:
        detail = (cp.stderr or "").strip()
        raise TrayError(t("err.keychainWriteDetail", detail) if detail else t("err.keychainWrite"))


def write_keychain_secret(raw):
    stored = encode_keychain_value(raw)
    if _test_home is not None:
        _write_keychain_via_security(stored)
        return
    status = _secitem_upsert(stored)
    if status != 0:
        raise TrayError(t("err.keychainWriteDetail", _sec_status_message(status)))


# --- Token parsing/validation (values are never printed; only shape and email are inspected) ---
ACCESS_KEYS = ("access_token", "accessToken", "token", "bearerToken", "auth_token", "authToken")
REFRESH_KEYS = ("refresh_token", "refreshToken")
ID_KEYS = ("id_token", "idToken")


def _nonempty_str(d, keys):
    if not isinstance(d, dict):
        return ""
    for k in keys:
        v = d.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def parse_token_payload(raw):
    """(text to parse, token dict) -- accepts both nested {"token": {...}} and flat JSON."""
    text = decode_keychain_value(raw)
    try:
        doc = json.loads(text)
    except Exception:
        raise TrayError(t("err.profileTokenResave"))
    if not isinstance(doc, dict):
        raise TrayError(t("err.profileTokenResave"))
    token = doc.get("token")
    if not isinstance(token, dict):
        token = doc
    return text, token


def token_valid(raw):
    try:
        _, token = parse_token_payload(raw)
    except TrayError:
        return False
    return bool(
        _nonempty_str(token, REFRESH_KEYS)
        or _nonempty_str(token, ID_KEYS)
        or _nonempty_str(token, ACCESS_KEYS)
    )


def token_email(raw):
    """Extract the email from the id_token JWT payload or the id_token_email/email field ('' if none)."""
    try:
        text, token = parse_token_payload(raw)
    except TrayError:
        return ""
    try:
        m = re.search(r'"id_token"\s*:\s*"([^"]+)"', text)
        if m:
            parts = m.group(1).split(".")
            if len(parts) >= 2:
                payload = parts[1].replace("-", "+").replace("_", "/")
                payload += "=" * (-len(payload) % 4)
                doc = json.loads(base64.b64decode(payload).decode("utf-8"))
                email = doc.get("email", "")
                if isinstance(email, str) and email.strip():
                    return email.strip()
        root = json.loads(text)
        for container in (root, token):
            found = _nonempty_str(container, ("id_token_email", "email"))
            if found:
                return found
        return ""
    except Exception:
        return ""


def token_access_refresh(raw):
    try:
        _, token = parse_token_payload(raw)
    except TrayError:
        return "", "", ""
    return (
        _nonempty_str(token, ACCESS_KEYS),
        _nonempty_str(token, REFRESH_KEYS),
        _nonempty_str(token, ID_KEYS),
    )


def token_expiry_ms(raw):
    """Compute expiry_date (ms) for oauth_creds.json. '' if unknown."""
    try:
        _, token = parse_token_payload(raw)
    except TrayError:
        return ""
    if not isinstance(token, dict):
        return ""
    for key in ("expiry_timestamp", "expires_at", "expiresAt", "expiry_date"):
        v = token.get(key)
        if isinstance(v, (int, float)) and v > 0:
            return int(v if v > 10_000_000_000 else v * 1000)
    v = token.get("expiry")
    if isinstance(v, (int, float)) and v > 0:
        return int(v if v > 10_000_000_000 else v * 1000)
    if isinstance(v, str) and v.strip():
        s = v.strip()
        try:
            num = float(s)
            if num > 0:
                return int(num if num > 10_000_000_000 else num * 1000)
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            return int(dt.timestamp() * 1000)
        except ValueError:
            pass
    return ""


# --- Aliases: aliases.json { "email": "alias" } ---
_alias_cache = None
_alias_error = ""


def _read_aliases_file():
    mapping = {}
    path = aliases_file()
    if not os.path.isfile(path):
        return mapping
    # Throw on parse failure so a config reload reports broken JSON right away.
    # utf-8-sig: also read BOM (+CRLF) files saved by Notepad etc. (the repo's default file has a BOM)
    with open(path, "r", encoding="utf-8-sig", newline=None) as f:
        doc = json.load(f)
    if not isinstance(doc, dict):
        raise TrayError(t("err.aliasesNotObject"))
    for k, v in doc.items():
        if isinstance(v, str) and v.strip():
            mapping[k] = v.strip()
    return mapping


def read_aliases():
    global _alias_cache, _alias_error
    if _alias_cache is not None:
        return _alias_cache
    try:
        _alias_cache = _read_aliases_file()
    except Exception as e:
        _alias_cache = {}
        _alias_error = str(e)
    return _alias_cache


def alias_error():
    read_aliases()
    return _alias_error


def reset_alias_cache():
    global _alias_cache, _alias_error
    _alias_cache = None
    _alias_error = ""


def display_name(name, aliases=None):
    if aliases is None:
        aliases = read_aliases()
    return aliases.get(name, name)


def write_aliases(mapping):
    path = aliases_file()
    if not mapping:
        # Write an empty object as a literal
        with open(path, "w", encoding="utf-8") as f:
            f.write("{}")
        return
    with open(path, "w", encoding="utf-8") as f:
        json.dump({k: mapping[k] for k in sorted(mapping)}, f, ensure_ascii=False, indent=2)
        f.write("\n")


# --- Time formatting ---
def profile_last_used(name):
    d = os.path.join(profiles_dir(), name)
    stamp = os.path.join(d, "last_used.txt")
    if os.path.isfile(stamp):
        try:
            with open(stamp, "r", encoding="utf-8") as f:
                return datetime.fromisoformat(f.read().strip())
        except Exception:
            pass
    token_file = os.path.join(d, "keychain.txt")
    if os.path.isfile(token_file):
        try:
            return datetime.fromtimestamp(os.path.getmtime(token_file))
        except OSError:
            pass
    if os.path.isdir(d):
        try:
            return datetime.fromtimestamp(os.path.getmtime(d))
        except OSError:
            pass
    return datetime.now()


def set_profile_last_used(name, when=None):
    d = os.path.join(profiles_dir(), name)
    if not os.path.isdir(d):
        return
    atomic_write_text(os.path.join(d, "last_used.txt"), (when or datetime.now()).isoformat(), mode=0o600)


def format_time_ago(when):
    if when is None:
        return t("time.unknown")
    if not isinstance(when, datetime):
        try:
            when = datetime.fromisoformat(str(when))
        except Exception:
            return t("time.unknown")
    diff = datetime.now() - when
    secs = diff.total_seconds()
    if secs < 60:
        return t("time.justNow")
    if secs < 3600:
        m = max(1, int(secs // 60))
        return t("time.minAgo", m)
    if secs < 86400:
        h = int(secs // 3600)
        m = int((secs % 3600) // 60)
        if m == 0:
            return t("time.hourAgo", h)
        return t("time.hourMinAgo", h, m)
    d = int(secs // 86400)
    h = int((secs % 86400) // 3600)
    if d < 2 and h > 0:
        return t("time.dayHourAgo", d, h)
    return t("time.dayAgo", d)


# --- Atomic file write (for 0600 credential files) ---
def atomic_write_text(path, text, mode=0o600):
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=parent, prefix=".tmp-", suffix=".agm-tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = None
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
        tmp = None
    finally:
        if fd is not None:
            os.close(fd)
        if tmp is not None and os.path.exists(tmp):
            os.remove(tmp)


# --- Profiles ---
def get_profile_meta(name):
    d = os.path.join(profiles_dir(), name)
    token_file = os.path.join(d, "keychain.txt")
    email = ""
    token_ok = False
    has_token = os.path.isfile(token_file)
    if has_token:
        try:
            with open(token_file, "r", encoding="utf-8") as f:
                raw = f.read()
            token_ok = token_valid(raw)
            live = token_email(raw)
            if live:
                email = live
        except OSError:
            token_ok = False
    try:
        created = datetime.fromtimestamp(os.stat(d).st_ctime).strftime("%Y-%m-%d %H:%M")
    except OSError:
        created = ""
    return {
        "name": name,
        "alias": display_name(name),
        "email": email,
        "created": created,
        "last_used": profile_last_used(name),
        "has_token": has_token,
        "token_ok": token_ok,
        "dir": d,
    }


def get_profiles():
    base = profiles_dir()
    if not os.path.isdir(base):
        return []
    names = sorted(
        n for n in os.listdir(base) if os.path.isdir(os.path.join(base, n)) and not n.startswith(".")
    )
    return [get_profile_meta(n) for n in names]


def get_active_profile():
    try:
        with open(active_file(), "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def set_active_profile(name):
    os.makedirs(os.path.dirname(active_file()), exist_ok=True)
    atomic_write_text(active_file(), name, mode=0o644)


def copy_profile_data(src, dst):
    if not os.path.isdir(dst):
        os.makedirs(dst, exist_ok=True)
    for entry in os.listdir(src):
        if entry in SIDECAR_FILES:
            continue
        s = os.path.join(src, entry)
        t = os.path.join(dst, entry)
        if os.path.isdir(s) and not os.path.islink(s):
            shutil.copytree(s, t, symlinks=True)
        else:
            shutil.copy2(s, t)


def _stage_user_dir(data_dir, snapshot_dir):
    """User replacement step 1: move the existing User to a temporary name. Returns (User, tmp)."""
    user = os.path.join(data_dir, "User")
    tmp = user + "_switch_tmp"
    if os.path.lexists(tmp):
        if os.path.isdir(tmp) and not os.path.islink(tmp):
            shutil.rmtree(tmp)
        else:
            os.remove(tmp)
    renamed = False
    if os.path.lexists(user):
        os.rename(user, tmp)
        renamed = True
    try:
        copy_profile_data(snapshot_dir, user)
    except Exception:
        if os.path.isdir(user) and not os.path.islink(user):
            shutil.rmtree(user, ignore_errors=True)
        elif os.path.lexists(user):
            os.remove(user)
        if renamed:
            os.rename(tmp, user)
        raise
    return user, (tmp if renamed else None)


def _rollback_staged(staged):
    for user, tmp in staged:
        if os.path.isdir(user) and not os.path.islink(user):
            shutil.rmtree(user, ignore_errors=True)
        elif os.path.lexists(user):
            try:
                os.remove(user)
            except OSError:
                pass
        if tmp and os.path.lexists(tmp):
            os.rename(tmp, user)


def _commit_staged(staged):
    for _, tmp in staged:
        if tmp and os.path.lexists(tmp):
            if os.path.isdir(tmp) and not os.path.islink(tmp):
                shutil.rmtree(tmp, ignore_errors=True)
            else:
                try:
                    os.remove(tmp)
                except OSError:
                    pass


def quit_antigravity():
    cp = run_cmd(["pgrep", "-x", "Antigravity"])
    if cp.returncode != 0:
        return
    run_cmd(["osascript", "-e", 'tell application "Antigravity" to quit'])
    deadline = time.time() + 15
    while time.time() < deadline:
        if run_cmd(["pgrep", "-x", "Antigravity"]).returncode != 0:
            return
        time.sleep(0.3)
    run_cmd(["pkill", "-x", "Antigravity"])
    deadline = time.time() + 5
    while time.time() < deadline:
        if run_cmd(["pgrep", "-x", "Antigravity"]).returncode != 0:
            return
        time.sleep(0.3)


def launch_antigravity(app_path):
    run_cmd(["open", app_path])


def sync_gemini_files(raw, email):
    """Update the CLI/OAuth caches under ~/.gemini for the current token. All best-effort.

    google_accounts.json is written last, so that the active email points to
    token files that were just installed successfully (same order as the reference AntigravityManager).
    """
    gdir = gemini_dir()
    if not os.path.isdir(gdir):
        return
    try:
        _, token = parse_token_payload(raw)
    except TrayError:
        return
    if not isinstance(token, dict):
        return
    try:
        agy_path = os.path.join(gdir, "antigravity-cli", "antigravity-oauth-token")
        atomic_write_text(agy_path, raw.strip() + "\n", mode=0o600)
    except OSError:
        pass
    try:
        accounts_path = os.path.join(gdir, "google_accounts.json")
        accounts = {"active": None, "old": []}
        if os.path.isfile(accounts_path):
            with open(accounts_path, "r", encoding="utf-8") as f:
                doc = json.load(f)
            if not isinstance(doc, dict) or not isinstance(doc.get("old"), list):
                return  # leave a broken file alone
            accounts = {"active": doc.get("active"), "old": list(doc.get("old"))}
        old = [c for c in accounts["old"] if c != email]
        prev_active = accounts["active"]
        if not prev_active:
            # When google_accounts.json has no record (first sync),
            # active_profile.txt is the only clue to the previously active account
            try:
                prev_active = get_active_profile() or None
            except OSError:
                prev_active = None
        if prev_active and prev_active != email and prev_active not in old:
            old.append(prev_active)
        next_accounts = {"active": email, "old": old}

        access, refresh, id_token = token_access_refresh(raw)
        if access and refresh:
            expiry_ms = token_expiry_ms(raw)
            if not expiry_ms:
                expiry_ms = int(time.time() * 1000) + 3600 * 1000
            oauth = {
                "access_token": access,
                "refresh_token": refresh,
                "token_type": "Bearer",
                "expiry_date": expiry_ms,
                "scope": GOOGLE_OAUTH_SCOPE,
            }
            if id_token:
                oauth["id_token"] = id_token
            atomic_write_text(
                os.path.join(gdir, "oauth_creds.json"),
                json.dumps(oauth, indent=2) + "\n",
                mode=0o600,
            )
        atomic_write_text(accounts_path, json.dumps(next_accounts, indent=2) + "\n", mode=0o600)
    except (OSError, ValueError):
        pass


def switch_profile(name):
    snapshot = os.path.join(profiles_dir(), name)
    if not os.path.isdir(snapshot):
        raise TrayError(t("err.profileNotFound", name))
    token_file = os.path.join(snapshot, "keychain.txt")
    if not os.path.isfile(token_file):
        raise TrayError(t("err.profileNoToken", name))
    app_path = find_app_bundle()
    if not app_path:
        raise TrayError(t("err.appNotFound"))
    try:
        with open(token_file, "r", encoding="utf-8") as f:
            raw = f.read()
    except OSError as e:
        raise TrayError(t("err.profileTokenRead", e))
    if not token_valid(raw):
        raise TrayError(t("err.profileTokenInvalid", name))

    # Record the last-used time of the previously active account
    old_active = get_active_profile()
    if old_active and os.path.isdir(os.path.join(profiles_dir(), old_active)):
        set_profile_last_used(old_active)

    quit_antigravity()
    time.sleep(2)

    dirs = existing_data_dirs()
    staged = []
    try:
        for d in dirs:
            staged.append(_stage_user_dir(d, snapshot))
        # Replace the actual login token (without this the account does not change).
        # On failure, roll back the User folder too so no half-switched state remains.
        write_keychain_secret(raw.strip())
    except Exception:
        _rollback_staged(staged)
        raise
    _commit_staged(staged)

    try:
        sync_gemini_files(raw.strip(), name)
    except Exception:
        pass

    set_active_profile(name)
    set_profile_last_used(name)
    time.sleep(1)
    launch_antigravity(app_path)


def default_prompter():
    if rumps is None:
        raise TrayError(t("err.emailNoRumps"))
    w = rumps.Window(
        t("emailPrompt.msg"),
        t("save.title"),
        default_text="",
        ok=t("common.save"),
        cancel=t("common.cancel"),
        dimensions=(320, 24),
    )
    resp = w.run()
    if not resp.clicked:
        raise TrayError(t("err.saveCancelled"))
    return resp.text.strip()


def save_current_account(prompter=None):
    primary = primary_data_dir()
    user = os.path.join(primary, "User")
    if not os.path.isdir(user):
        raise TrayError(t("err.userDataNotFound"))
    raw = read_keychain_secret()
    if not token_valid(raw):
        raise TrayError(t("err.keychainInvalid"))
    email = token_email(raw)
    if not email:
        email = (prompter or default_prompter)().strip()
    if not email:
        raise TrayError(t("err.emailUnknown"))
    for ch in FORBIDDEN_NAME_CHARS:
        if ch in email:
            raise TrayError(t("err.emailInvalidFolder", email))
    if "/" in email or "\x00" in email:
        raise TrayError(t("err.emailInvalidFolder", email))
    base = profiles_dir()
    target = os.path.join(base, email)
    if os.path.isfile(os.path.join(target, "keychain.txt")):
        # An already saved account is not overwritten; it is ignored (same as Windows)
        set_active_profile(email)
        return ALREADY_EXISTS
    os.makedirs(base, exist_ok=True)
    os.makedirs(target, exist_ok=True)
    try:
        copy_profile_data(user, target)
    except Exception:
        shutil.rmtree(target, ignore_errors=True)
        raise
    atomic_write_text(os.path.join(target, "keychain.txt"), raw.strip() + "\n", mode=0o600)
    set_profile_last_used(email)
    set_active_profile(email)
    return email


# --- Account export and import (cross-platform: Windows DPAPI <-> macOS Keychain) ---
def export_all_profiles(zip_path):
    """Export all saved profiles into a single zip file (Windows compatible)."""
    import zipfile

    base = profiles_dir()
    if not os.path.isdir(base):
        raise TrayError(t("err.noProfiles"))
    profiles = get_profiles()
    if not profiles:
        raise TrayError(t("err.noExport"))

    tmp_dir = tempfile.mkdtemp(prefix="agm_export_")
    try:
        export_profiles_dir = os.path.join(tmp_dir, "profiles")
        os.makedirs(export_profiles_dir, exist_ok=True)
        exported_accounts = []

        for p in profiles:
            name = p["name"]
            src_dir = os.path.join(base, name)
            target_dir = os.path.join(export_profiles_dir, name)
            os.makedirs(target_dir, exist_ok=True)

            # 1. Create token.json
            raw_token = ""
            keychain_file = os.path.join(src_dir, "keychain.txt")
            if os.path.isfile(keychain_file):
                try:
                    with open(keychain_file, "r", encoding="utf-8") as f:
                        raw_token = decode_keychain_value(f.read().strip())
                except Exception:
                    pass
            elif os.path.isfile(os.path.join(src_dir, "token.json")):
                try:
                    with open(os.path.join(src_dir, "token.json"), "r", encoding="utf-8") as f:
                        raw_token = decode_keychain_value(f.read().strip())
                except Exception:
                    pass

            if raw_token:
                with open(os.path.join(target_dir, "token.json"), "w", encoding="utf-8") as f:
                    f.write(raw_token.strip())

            # 2. Copy last_used.txt
            last_used_file = os.path.join(src_dir, "last_used.txt")
            if os.path.isfile(last_used_file):
                shutil.copy2(last_used_file, os.path.join(target_dir, "last_used.txt"))

            # 3. Copy User folder data
            user_target = os.path.join(target_dir, "User")
            os.makedirs(user_target, exist_ok=True)
            copy_profile_data(src_dir, user_target)

            exported_accounts.append(name)

        # 4. Copy aliases.json
        aliases = read_aliases()
        with open(os.path.join(tmp_dir, "aliases.json"), "w", encoding="utf-8") as f:
            json.dump({k: aliases[k] for k in sorted(aliases)}, f, ensure_ascii=False, indent=2)

        # 5. Create manifest.json
        manifest = {
            "version": 1,
            "app": "antigravity-account-tray",
            "export_date": datetime.now().isoformat(),
            "source_platform": "macos",
            "accounts_count": len(exported_accounts),
            "accounts": exported_accounts,
        }
        with open(os.path.join(tmp_dir, "manifest.json"), "w", encoding="utf-8") as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)

        # 6. Create the zip file
        target_zip_dir = os.path.dirname(os.path.abspath(zip_path))
        if target_zip_dir and not os.path.exists(target_zip_dir):
            os.makedirs(target_zip_dir, exist_ok=True)
        if os.path.isfile(zip_path):
            os.remove(zip_path)
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for root, _, files in os.walk(tmp_dir):
                for file in files:
                    full_path = os.path.join(root, file)
                    rel_path = os.path.relpath(full_path, tmp_dir)
                    zf.write(full_path, rel_path)

        return len(exported_accounts)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _zip_relpath(name):
    """Turn backslash paths from a Windows zip into safe relative paths. None if they escape."""
    text = (name or "").replace("\\", "/").strip()
    if text.startswith("/"):
        return None
    parts = []
    for part in text.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            return None
        parts.append(part)
    return "/".join(parts)


def _extract_zip(zf, dest):
    """Also unpack backslash paths into the profiles/account/ structure."""
    for info in zf.infolist():
        rel = _zip_relpath(info.filename)
        if not rel:
            continue
        target = os.path.join(dest, *rel.split("/"))
        if info.is_dir() or str(info.filename).replace("\\", "/").endswith("/"):
            os.makedirs(target, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with zf.open(info, "r") as src, open(target, "wb") as out:
            shutil.copyfileobj(src, out)


def _read_text_file(path):
    # utf-8-sig: removes the BOM that Windows PowerShell adds.
    with open(path, "r", encoding="utf-8-sig") as f:
        return f.read().strip()


class ImportResult(int):
    """Import result object (int compatible).
    It can be treated as an integer (res == 1, int(res)), and
    res.added / res.skipped give the details.
    """
    added: int
    skipped: int

    def __new__(cls, added, skipped=0):
        obj = super(ImportResult, cls).__new__(cls, added)
        obj.added = int(added)
        obj.skipped = int(skipped)
        return obj

    def __repr__(self):
        return "ImportResult(added=%d, skipped=%d)" % (self.added, self.skipped)


def import_all_profiles(zip_path, overwrite=False):
    """Import profiles from a backup zip file (compatible with Windows and macOS).
    Already registered accounts are kept and skipped when overwrite=False (default).
    """
    import zipfile

    if not os.path.isfile(zip_path):
        raise TrayError(t("err.backupNotFound", zip_path))

    tmp_dir = tempfile.mkdtemp(prefix="agm_import_")
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            _extract_zip(zf, tmp_dir)

        profiles_source = os.path.join(tmp_dir, "profiles")
        if not os.path.isdir(profiles_source):
            profiles_source = tmp_dir

        base = profiles_dir()
        os.makedirs(base, exist_ok=True)

        imported_count = 0
        skipped_count = 0
        for entry in os.listdir(profiles_source):
            src_profile_dir = os.path.join(profiles_source, entry)
            if not os.path.isdir(src_profile_dir):
                continue
            if entry in ("profiles", "__MACOSX", ".git"):
                continue

            # Find the token file: token.json -> keychain.txt
            raw_token = ""
            token_json_file = os.path.join(src_profile_dir, "token.json")
            keychain_file = os.path.join(src_profile_dir, "keychain.txt")

            if os.path.isfile(token_json_file):
                try:
                    raw_token = _read_text_file(token_json_file)
                except OSError:
                    pass
            elif os.path.isfile(keychain_file):
                try:
                    raw_token = _read_text_file(keychain_file)
                except OSError:
                    pass

            if not raw_token or not token_valid(raw_token):
                continue

            target_dir = os.path.join(base, entry)
            if os.path.isdir(target_dir):
                if not overwrite:
                    skipped_count += 1
                    continue
                shutil.rmtree(target_dir, ignore_errors=True)
            os.makedirs(target_dir, exist_ok=True)

            # 1. Write keychain.txt (0600)
            atomic_write_text(os.path.join(target_dir, "keychain.txt"), raw_token + "\n", mode=0o600)

            # 2. Copy last_used.txt
            src_last_used = os.path.join(src_profile_dir, "last_used.txt")
            if os.path.isfile(src_last_used):
                shutil.copy2(src_last_used, os.path.join(target_dir, "last_used.txt"))
            else:
                set_profile_last_used(entry)

            # 3. Copy User data
            src_user = os.path.join(src_profile_dir, "User")
            if os.path.isdir(src_user):
                copy_profile_data(src_user, target_dir)
            else:
                copy_profile_data(src_profile_dir, target_dir)

            imported_count += 1

        # 4. Merge aliases.json
        import_aliases_file = os.path.join(tmp_dir, "aliases.json")
        if os.path.isfile(import_aliases_file):
            try:
                with open(import_aliases_file, "r", encoding="utf-8-sig") as f:
                    new_aliases = json.load(f)
                if isinstance(new_aliases, dict):
                    current_aliases = read_aliases()
                    merged = {}
                    if overwrite:
                        merged = dict(current_aliases)
                        for k, v in new_aliases.items():
                            if isinstance(v, str) and v.strip():
                                merged[k] = v.strip()
                    else:
                        # Add the backup's aliases first, then overwrite with local ones to keep existing settings
                        for k, v in new_aliases.items():
                            if isinstance(v, str) and v.strip():
                                merged[k] = v.strip()
                        for k, v in current_aliases.items():
                            if isinstance(v, str) and v.strip():
                                merged[k] = v.strip()
                    write_aliases(merged)
                    reset_alias_cache()
            except Exception:
                pass

        return ImportResult(imported_count, skipped_count)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


# The old NSUserNotification (rumps.notification) is ignored on macOS 26.
# Send via UNUserNotificationCenter and draw a banner even while the app is frontmost.
_UN_AUTH_ALERT = 1 << 2
_UN_AUTH_SOUND = 1 << 1
_UN_PRESENT_BANNER = 1 << 4
_UN_PRESENT_LIST = 1 << 3
_UN_PRESENT_SOUND = 1 << 1
_UN_STATUS_NOT_DETERMINED = 0
_UN_STATUS_DENIED = 1
_UN_STATUS_AUTHORIZED = 2
_UN_STATUS_PROVISIONAL = 3
_notification_delegate = None
_notification_denied_told = False


def notification_presentation_options():
    return _UN_PRESENT_BANNER | _UN_PRESENT_LIST | _UN_PRESENT_SOUND


def _log_notify(text):
    try:
        print("notify: %s" % text, file=sys.stderr, flush=True)
    except Exception:
        pass


def _register_notification_metadata():
    import objc

    def block(index, *arg_types):
        arguments = {0: {"type": b"^v"}}
        for offset, arg_type in enumerate(arg_types, start=1):
            arguments[offset] = {"type": arg_type}
        return {"arguments": {index: {"callable": {"retval": {"type": b"v"}, "arguments": arguments}}}}

    objc.registerMetaDataForSelector(
        b"UNUserNotificationCenter",
        b"getNotificationSettingsWithCompletionHandler:",
        block(2, b"@"),
    )
    objc.registerMetaDataForSelector(
        b"UNUserNotificationCenter",
        b"requestAuthorizationWithOptions:completionHandler:",
        block(3, b"Z", b"@"),
    )
    objc.registerMetaDataForSelector(
        b"UNUserNotificationCenter",
        b"addNotificationRequest:withCompletionHandler:",
        block(3, b"@"),
    )
    # Must be registered before creating the class so the banner callback signature matches.
    objc.registerMetaDataForSelector(
        b"UserNotificationDelegate",
        b"userNotificationCenter:willPresentNotification:withCompletionHandler:",
        block(4, b"Q"),
    )


def _load_user_notifications():
    from Foundation import NSBundle

    bundle = NSBundle.bundleWithPath_("/System/Library/Frameworks/UserNotifications.framework")
    if bundle is None or not bundle.load():
        raise TrayError(t("err.userNotifications"))
    _register_notification_metadata()


def _notification_delegate_obj():
    global _notification_delegate
    if _notification_delegate is not None:
        return _notification_delegate
    from Foundation import NSObject

    _load_user_notifications()

    class UserNotificationDelegate(NSObject):
        def userNotificationCenter_willPresentNotification_withCompletionHandler_(
            self, _center, _notification, completion
        ):
            # A running menu bar app counts as frontmost, so notifications are dropped unless the banner is enabled here.
            completion(notification_presentation_options())

    _notification_delegate = UserNotificationDelegate.alloc().init()
    return _notification_delegate


def _notification_center():
    import objc

    _load_user_notifications()
    center = objc.lookUpClass("UNUserNotificationCenter").currentNotificationCenter()
    delegate = _notification_delegate_obj()
    if center.delegate() is not delegate:
        center.setDelegate_(delegate)
    return center


def _auth_status(settings):
    try:
        return int(settings.authorizationStatus())
    except Exception:
        return _UN_STATUS_NOT_DETERMINED


def _ns_error(error):
    if error is None:
        return ""
    try:
        return str(error.localizedDescription())
    except Exception:
        return str(error)


def _on_main(fn):
    try:
        from Foundation import NSOperationQueue, NSThread

        if NSThread.isMainThread():
            fn()
            return
        NSOperationQueue.mainQueue().addOperationWithBlock_(fn)
    except Exception:
        fn()


def _drain_main(seconds):
    """Give the notification banner time to draw. Just sleeping the main thread drops the banner."""
    try:
        from Foundation import NSDate, NSRunLoop

        NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(seconds))
    except Exception:
        time.sleep(seconds)


def _alert_notice(title, message, denied=False):
    global _notification_denied_told
    if rumps is None:
        return
    extra = ""
    if denied and not _notification_denied_told:
        _notification_denied_told = True
        extra = "\n\n" + t("notify.deniedHint", BUNDLE_DISPLAY_NAME)
    try:
        rumps.alert(str(title or t("app.name")), str(message or "") + extra)
    except Exception as e:
        _log_notify("alert: %s" % e)


def _enqueue_notification(center, title, message):
    import objc
    import uuid

    content = objc.lookUpClass("UNMutableNotificationContent").alloc().init()
    content.setTitle_(t("app.title"))
    content.setSubtitle_(str(title or ""))
    content.setBody_(str(message or ""))
    try:
        content.setSound_(objc.lookUpClass("UNNotificationSound").defaultSound())
    except Exception:
        pass
    request = objc.lookUpClass("UNNotificationRequest").requestWithIdentifier_content_trigger_(
        str(uuid.uuid4()), content, None
    )

    def done(error):
        if error is None:
            _log_notify("posted")
            return
        _log_notify("post: %s" % _ns_error(error))
        _on_main(lambda: _alert_notice(title, message))

    center.addNotificationRequest_withCompletionHandler_(request, done)


def _deliver_notification(center, title, message):
    def on_settings(settings):
        status = _auth_status(settings)
        if status in (_UN_STATUS_AUTHORIZED, _UN_STATUS_PROVISIONAL):
            _on_main(lambda: _enqueue_notification(center, title, message))
            return
        if status == _UN_STATUS_DENIED:
            _log_notify("denied")
            _on_main(lambda: _alert_notice(title, message, denied=True))
            return

        def on_auth(granted, error):
            if error is not None:
                _log_notify("auth: %s" % _ns_error(error))
            if granted:
                _on_main(lambda: _enqueue_notification(center, title, message))
            else:
                _log_notify("denied")
                _on_main(lambda: _alert_notice(title, message, denied=True))

        def ask():
            try:
                _activate_for_panel()
                center.requestAuthorizationWithOptions_completionHandler_(
                    _UN_AUTH_ALERT | _UN_AUTH_SOUND, on_auth
                )
            except Exception as e:
                _log_notify("auth: %s" % e)
                _alert_notice(title, message)

        _on_main(ask)

    center.getNotificationSettingsWithCompletionHandler_(on_settings)


def prepare_notifications():
    """Ask for permission only once right after launch. If granted, show a confirmation banner."""
    if rumps is None:
        return
    _log_notify("prepare")
    try:
        center = _notification_center()
    except Exception as e:
        _log_notify("center: %s" % e)
        return

    def on_settings(settings):
        status = _auth_status(settings)
        _log_notify("status %s" % status)
        if status != _UN_STATUS_NOT_DETERMINED:
            return

        def on_auth(granted, error):
            if error is not None:
                _log_notify("auth: %s" % _ns_error(error))
            _log_notify("granted %s" % bool(granted))
            if granted:
                _on_main(
                    lambda: _enqueue_notification(
                        center, t("notify.permTitle"), t("notify.permBody")
                    )
                )

        def ask():
            try:
                _log_notify("asking")
                _activate_for_panel()
                center.requestAuthorizationWithOptions_completionHandler_(
                    _UN_AUTH_ALERT | _UN_AUTH_SOUND, on_auth
                )
            except Exception as e:
                _log_notify("auth: %s" % e)

        _on_main(ask)

    center.getNotificationSettingsWithCompletionHandler_(on_settings)


# --- UI (rumps) ---
def notify(title, message):
    if rumps is None:
        return
    try:
        center = _notification_center()
    except Exception as e:
        _log_notify("center: %s" % e)
        _alert_notice(title, message)
        return
    _deliver_notification(center, title, message)


def alert_error(message):
    if rumps is None:
        raise TrayError(message)
    try:
        rumps.alert(t("app.title"), message)
    except Exception:
        pass


def _switch_cb(name):
    def cb(_sender):
        switch_account(name)

    return cb


def switch_account(name):
    notify(t("switch.switchingTitle"), t("switch.switching", display_name(name)))
    _drain_main(0.4)
    try:
        switch_profile(name)
    except Exception as e:
        alert_error(t("switch.failed", e))
        return
    if APP is not None:
        rebuild_menu(APP)
    notify(t("switch.doneTitle"), t("switch.done", display_name(name)))


def save_account():
    try:
        email = save_current_account()
    except Exception as e:
        alert_error(t("save.failed", e))
        return
    if email == ALREADY_EXISTS:
        if APP is not None:
            rebuild_menu(APP)
        notify(t("save.title"), t("save.exists"))
        return
    if APP is not None:
        rebuild_menu(APP)
    notify(t("save.title"), t("save.done", display_name(email)))


def open_config():
    try:
        path = aliases_file()
        if not os.path.isfile(path):
            mapping = {}
            for p in get_profiles():
                mapping[p["name"]] = p["alias"]
            write_aliases(mapping)
        run_cmd(["open", path])
    except Exception as e:
        alert_error(t("config.openFailed", e))


def reload_config():
    try:
        reset_alias_cache()
        read_aliases()
        if APP is not None:
            rebuild_menu(APP)
        if alias_error():
            alert_error(t("config.aliasSyntax", alias_error()))
            return
        notify(t("config.reloadTitle"), t("config.reloaded"))
    except Exception as e:
        alert_error(t("config.reloadFailed", e))


def _activate_for_panel():
    """For a menu-bar-only app, osascript file dialogs do not come to the front. Open the app panel directly."""
    from AppKit import NSApplication

    app = NSApplication.sharedApplication()
    app.activateIgnoringOtherApps_(True)
    return app


def choose_save_file(default_name):
    try:
        from AppKit import NSSavePanel, NSModalResponseOK

        _activate_for_panel()
        panel = NSSavePanel.savePanel()
        panel.setTitle_(t("panel.exportTitle"))
        panel.setNameFieldStringValue_(default_name if default_name.endswith(".zip") else default_name + ".zip")
        panel.setCanCreateDirectories_(True)
        try:
            panel.setAllowedFileTypes_(["zip"])
        except Exception:
            pass
        if panel.runModal() != NSModalResponseOK or panel.URL() is None:
            return None
        res = str(panel.URL().path())
        if not res.endswith(".zip"):
            res += ".zip"
        return res
    except Exception as e:
        raise TrayError(t("err.savePanel", e))


def choose_open_file():
    try:
        from AppKit import NSOpenPanel, NSModalResponseOK

        _activate_for_panel()
        panel = NSOpenPanel.openPanel()
        panel.setTitle_(t("panel.importTitle"))
        panel.setPrompt_(t("panel.importPrompt"))
        panel.setCanChooseFiles_(True)
        panel.setCanChooseDirectories_(False)
        panel.setAllowsMultipleSelection_(False)
        try:
            panel.setAllowedFileTypes_(["zip"])
        except Exception:
            pass
        if panel.runModal() != NSModalResponseOK:
            return None
        urls = panel.URLs()
        if not urls:
            return None
        return str(urls[0].path())
    except Exception as e:
        raise TrayError(t("err.openPanel", e))


def export_accounts_ui():
    default_name = "antigravity-accounts-export-%s.zip" % datetime.now().strftime("%Y%m%d_%H%M")
    path = choose_save_file(default_name)
    if not path:
        return
    try:
        if cli_node():
            with tempfile.TemporaryDirectory(dir=os.path.dirname(path)) as stage:
                archive = os.path.join(stage, "accounts.zip")
                count = export_all_profiles(archive) if get_profiles() else 0
                if cli_command("snapshot")["readyCLICount"]:
                    result = cli_command("append-backup" if count else "export-cli", archive)
                    count += result.get("cliAccounts") or result.get("exported", 0)
                if not count:
                    raise TrayError(t("export.none"))
                os.chmod(archive, 0o600)
                os.link(archive, path)
        else:
            count = export_all_profiles(path)
        notify(t("export.title"), t("export.done", count))
    except Exception as e:
        alert_error(t("export.failed", e))


def import_accounts_ui():
    path = choose_open_file()
    if not path:
        return
    try:
        info = cli_command("inspect-backup", path) if cli_node() else {}
        res = import_all_profiles(path) if not info or info["hasDesktopProfiles"] else ImportResult(0)
        if info.get("hasCLICredentials"):
            result = cli_command("import-backup", path)
            res = ImportResult(res.added + result["added"], res.skipped + result["skipped"])
        if APP is not None:
            rebuild_menu(APP)
        added = getattr(res, "added", int(res))
        skipped = getattr(res, "skipped", 0)

        if added > 0 and skipped > 0:
            notify(t("import.title"), t("import.addedKeptNotify", added, skipped))
            try:
                rumps.alert(
                    t("import.title"),
                    t("import.addedKeptAlert", added, skipped),
                )
            except Exception:
                pass
        elif added > 0:
            notify(t("import.title"), t("import.addedNotify", added))
            try:
                rumps.alert(
                    t("import.title"),
                    t("import.addedAlert", added),
                )
            except Exception:
                pass
        elif skipped > 0:
            notify(t("import.title"), t("import.noneNewNotify", skipped))
            try:
                rumps.alert(
                    t("import.title"),
                    t("import.noneNewAlert", skipped),
                )
            except Exception:
                pass
        else:
            alert_error(t("import.noValid"))
    except Exception as e:
        alert_error(t("import.failed", e))


def cli_node():
    if sys.platform != "darwin" or _test_home is not None:
        return None
    if not os.path.isfile(os.path.join(repo_root(), "cli-mcp", ".runtime", "agy", "agy")):
        return None
    for directory in ("/opt/homebrew/bin", "/usr/local/bin"):
        node = os.path.join(directory, "node")
        if os.access(node, os.X_OK):
            return node
    return shutil.which("node")


def cli_command(*args):
    path = os.path.join(repo_root(), "cli-mcp", "scripts", "tray-bridge.mjs")
    result = subprocess.run([cli_node(), path, *args], capture_output=True, text=True, timeout=105)
    if result.returncode:
        raise TrayError(result.stderr.strip() or t("err.cliRequest"))
    return json.loads(result.stdout)


def cli_menu_action(*args):
    def action(_):
        try:
            cli_command(*args)
            if APP is not None:
                rebuild_menu(APP)
        except (OSError, ValueError, TrayError, subprocess.TimeoutExpired) as error:
            alert_error(str(error))
    return action


def cli_login(script, *args):
    path = os.path.join(repo_root(), "cli-mcp", "scripts", script)
    command = shlex.join([cli_node(), path, *args])
    applescript = 'on run argv\n tell application "Terminal"\n activate\n do script (item 1 of argv)\n end tell\nend run'
    subprocess.Popen(["/usr/bin/osascript", "-e", applescript, command],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def refresh_cli_usage(interactive=False, account_id=None):
    if not cli_node() or getattr(refresh_cli_usage, "running", False):
        return
    refresh_cli_usage.running = True

    def refresh():
        try:
            result = cli_command("quota", account_id) if account_id else cli_command("quota-all")
            if account_id:
                quota = result.get("quota") or {}
                buckets = quota.get("buckets", [])
                details = [result["error"]] if result.get("error") else []
                for bucket in buckets:
                    percent = bucket.get("remainingPercent")
                    detail = "%s · %s" % (bucket["id"], str(percent) + "%" if percent is not None else "—")
                    detail += " · " + quota_reset_text(bucket.get("resetAt"), include_time=True)
                    details.append(detail)
                _on_main(lambda: rumps.alert(t("quota.title"), "\n".join(details) or t("quota.none")))
            elif interactive:
                _on_main(lambda: notify(t("usage.title"), t("usage.refreshed",
                                        result["succeeded"], result["total"])))
        except (OSError, ValueError, TrayError, subprocess.TimeoutExpired) as error:
            if interactive:
                message = str(error)
                _on_main(lambda: alert_error(message))
        finally:
            def done():
                refresh_cli_usage.running = False
                if APP is not None:
                    rebuild_menu(APP)
            _on_main(done)

    threading.Thread(target=refresh, daemon=True).start()


def toggle_automatic_quota(_):
    global _automatic_quota
    _automatic_quota = not _automatic_quota
    if _automatic_quota:
        refresh_cli_usage()
    if APP is not None:
        rebuild_menu(APP)


def cli_quota_buckets(row):
    return {bucket["id"]: bucket for bucket in (row.get("quota") or {}).get("buckets", [])}


def quota_reset_text(reset_at, *, now=None, include_time=False):
    try:
        reset = datetime.fromisoformat(reset_at)
        if reset.tzinfo is None:
            return t("reset.unknown")
    except (TypeError, ValueError):
        return t("reset.unknown")
    seconds = (reset - (now or datetime.now(reset.tzinfo))).total_seconds()
    if seconds <= 0:
        text = t("reset.passed")
    elif seconds < 60:
        text = t("reset.lt1m")
    else:
        hours, minutes = divmod(int(seconds // 60), 60)
        text = t("reset.hourMin", hours, minutes) if hours else t("reset.min", minutes)
    if include_time:
        text += t("reset.at", reset.astimezone().strftime("%m/%d %H:%M"))
    return text


def cli_usage_summary(buckets, account_id, *, now=None):
    if not buckets:
        return t("quota.notChecked") if account_id else t("cli.notRegistered")
    windows = []
    for label, key in ((t("quota.weekly"), "gemini-weekly"), (t("quota.5h"), "gemini-5h")):
        bucket = buckets.get(key)
        if bucket is None:
            windows.append(label + " —")
            continue
        percent = bucket.get("remainingPercent")
        balance = "%s%%" % percent if percent is not None else "—"
        windows.append("%s %s (%s)" % (label, balance, quota_reset_text(bucket.get("resetAt"), now=now)))
    return " · ".join(windows)


def update_cli_countdowns(app):
    usage = app.menu.get(t("menu.usage"))
    if usage is None:
        return
    for item in usage.values():
        countdown = getattr(item, "_quota_countdown", None)
        if countdown:
            title, buckets, account_id = countdown
            item.title = "%s · %s" % (title, cli_usage_summary(buckets, account_id))


def cli_display_order(row):
    plan = row.get("subscription", "").casefold()
    rank = {"ultra": 0, "pro": 1, "jio": 2, "free": 3}.get(plan, 50 if plan else 99)
    buckets = cli_quota_buckets(row)
    weekly, hours = (buckets.get(key, {}).get("remainingPercent") for key in ("gemini-weekly", "gemini-5h"))
    return rank, plan, -weekly if weekly is not None else 1, -hours if hours is not None else 1, row["label"].casefold()


def cli_account_edit(row, field):
    label = row["label"] if field == "rename" else row["subscription"]
    _activate_for_panel()
    result = rumps.Window(message=t("edit.name") if field == "rename" else t("edit.plan"),
                          default_text=label, title=t("app.name"), cancel=True).run()
    if result.clicked:
        cli_menu_action(field, row["key"], result.text)(None)


def delete_unified_account(row):
    confirmed = rumps.alert(t("delete.title"), t("delete.confirm", row["label"]), cancel=True)
    if confirmed != 1:
        return
    try:
        name = row.get("ideProfileName")
        if name == get_active_profile() or row.get("cliInUse"):
            raise TrayError(t("err.deleteInUse"))
        target = os.path.join(profiles_dir(), name) if name else None
        if target and (os.path.basename(name) != name or name in (".", "..") or os.path.islink(target)):
            raise TrayError(t("err.profilePath"))
        if row.get("cliAccountId"):
            cli_command("archive-cli", row["cliAccountId"])
        if target:
            shutil.rmtree(target)
        if APP is not None:
            rebuild_menu(APP)
    except (OSError, ValueError, TrayError, subprocess.TimeoutExpired) as error:
        alert_error(str(error))


def unified_cli_menus(snapshot):
    rows = sorted(snapshot["accounts"], key=cli_display_order)
    cli = rumps.MenuItem(t("menu.cliDefault"))
    accounts = rumps.MenuItem(t("menu.accounts"))
    usage = rumps.MenuItem(t("menu.usage"))
    usage.add(rumps.MenuItem(t("menu.refreshNow"), callback=lambda _: refresh_cli_usage(True)))
    usage.add(rumps.MenuItem(("✓ " if _automatic_quota else "") + t("menu.autoRefresh"), callback=toggle_automatic_quota))
    usage.add(None)
    usage_group = cli_group = None
    for row in rows:
        label = row["label"]
        email = row["email"]
        title = "%s · %s" % (label, email) if email and email != label else label
        account_id = row.get("cliAccountId")
        plan = row["subscription"]
        group = plan.casefold()
        if plan:
            title = "[%s] %s" % (plan, title)
        item = rumps.MenuItem(title)
        item.add(rumps.MenuItem(t("menu.rename"), callback=lambda _, row=row: cli_account_edit(row, "rename")))
        item.add(rumps.MenuItem(t("menu.changePlan"), callback=lambda _, row=row: cli_account_edit(row, "set-subscription")))
        if account_id:
            if row["cliReady"]:
                if cli_group is not None and group != cli_group:
                    cli.add(None)
                cli_group = group
                selected = row["cliSelected"]
                cli.add(rumps.MenuItem(("✓ " if selected else "") + title,
                                       callback=None if selected else cli_menu_action("select", account_id)))
            enabled = row["cliEnabled"]
            item.add(rumps.MenuItem(t("menu.cliExclude") if enabled else t("menu.cliInclude"),
                                    callback=cli_menu_action("enabled", account_id, "false" if enabled else "true")))
            item.add(rumps.MenuItem(t("menu.archiveCli"), callback=lambda _, r=row:
                                    cli_menu_action("archive-cli", r["cliAccountId"])(None)
                                    if rumps.alert(t("archive.title"), r["label"], cancel=True) == 1 else None))
        if usage_group is not None and group != usage_group:
            usage.add(None)
        usage_group = group
        buckets = cli_quota_buckets(row)
        usage_item = rumps.MenuItem(
            "%s · %s" % (title, cli_usage_summary(buckets, account_id)),
            callback=(lambda _, account_id=account_id: refresh_cli_usage(True, account_id)) if account_id else None,
        )
        if buckets:
            usage_item._quota_countdown = (title, buckets, account_id)
        usage.add(usage_item)
        if not row.get("ideActive"):
            item.add(rumps.MenuItem(t("menu.deleteAccount"), callback=lambda _, row=row: delete_unified_account(row)))
        accounts.add(item)

    rotation = snapshot["rotation"]
    rotate = rumps.MenuItem(("✓ " if rotation["enabled"] else "") + t("menu.rotation"),
                            callback=cli_menu_action("rotation", "off" if rotation["enabled"] else "on"))
    current = rumps.MenuItem(t("menu.currentJobs", len(snapshot["activeJobs"])))
    def show_jobs(_):
        try:
            jobs = cli_command("snapshot")["jobs"]
        except (OSError, ValueError, TrayError, subprocess.TimeoutExpired) as error:
            alert_error(str(error))
            return
        latest = ["%s · %s · %s" % (job["state"], job.get("ownerLabel") or "CLI", job.get("title") or job["jobId"])
                  for job in jobs[:20]]
        rumps.alert(t("jobs.title"), "\n".join(latest) or t("jobs.none"))
    settings = rumps.MenuItem(t("menu.tools"))
    settings.add(rumps.MenuItem(t("menu.relogin"), callback=lambda _: cli_login("login.mjs")))
    settings.add(rumps.MenuItem(t("menu.refreshList"), callback=cli_menu_action("sync")))
    settings.add(rumps.MenuItem(t("menu.openAliases"), callback=lambda _: open_config()))
    def open_subscriptions(_):
        file = os.path.join(repo_root(), "subscriptions.json")
        if not os.path.exists(file):
            atomic_write_text(file, "{}\n")
        run_cmd(["/usr/bin/open", "-e", file])
    settings.add(rumps.MenuItem(t("menu.openSubs"), callback=open_subscriptions))
    settings.add(rumps.MenuItem(t("menu.export"), callback=lambda _: export_accounts_ui()))
    settings.add(rumps.MenuItem(t("menu.import"), callback=lambda _: import_accounts_ui()))
    settings.add(None)
    settings.add(language_menu())
    return [None, cli, current, rotate, rumps.MenuItem(t("menu.jobs"), callback=show_jobs),
            None, usage, accounts, settings]


def rebuild_menu(app):
    """Rebuild the whole menu. rumps has no 'on open' hook, so it is refreshed
    right after save/switch/reload and at launch."""
    if rumps is None:
        return
    reset_alias_cache()
    read_aliases()
    profiles = get_profiles()
    active = get_active_profile()

    switch_menu = rumps.MenuItem(t("menu.change"))
    if alias_error():
        item = rumps.MenuItem(t("menu.aliasError"))
        item.set_callback(None)
        switch_menu.add(item)
    if not profiles:
        item = rumps.MenuItem(t("menu.noSaved"))
        item.set_callback(None)
        switch_menu.add(item)
    else:
        # Longest-idle accounts on top, recent ones at the bottom (same as Windows)
        inactive = sorted(
            [m for m in profiles if m["name"] != active],
            key=lambda m: (m["last_used"], m["alias"]),
        )
        current = [m for m in profiles if m["name"] == active]
        for m in inactive:
            title = "%s (%s)" % (m["alias"], format_time_ago(m["last_used"]))
            if not m["token_ok"]:
                title += " — " + t("menu.tokenError")
            item = rumps.MenuItem(title, callback=_switch_cb(m["name"]))
            if not m["token_ok"]:
                item.set_callback(None)
            switch_menu.add(item)
        if current:
            if inactive:
                switch_menu.add(None)  # separator
            for m in current:
                title = "✓ %s (%s)" % (m["alias"], t("menu.inUse"))
                if not m["token_ok"]:
                    title += " — " + t("menu.tokenError")
                item = rumps.MenuItem(title)
                item.set_callback(None)
                switch_menu.add(item)

    if cli_node():
        try:
            snapshot = cli_command("snapshot")
        except (OSError, ValueError, TrayError, subprocess.TimeoutExpired) as error:
            print("CLI menu update failed:", error, file=sys.stderr)
        else:
            switch_menu = rumps.MenuItem(t("menu.switch"))
            by_name = {profile["name"]: profile for profile in profiles}
            group = None
            for row in sorted(snapshot["accounts"], key=cli_display_order):
                profile = by_name.get(row.get("ideProfileName"))
                if not profile:
                    continue
                plan = row["subscription"]
                if group is not None and group != plan.casefold():
                    switch_menu.add(None)
                group = plan.casefold()
                title = ("[%s] " % plan if plan else "") + profile["alias"]
                selected = profile["name"] == active
                if selected:
                    title = "✓ " + title
                if not profile["token_ok"]:
                    title += " · " + t("menu.loginCheck")
                callback = _switch_cb(profile["name"]) if profile["token_ok"] and not selected else None
                switch_menu.add(rumps.MenuItem(title, callback=callback))
            if not profiles:
                switch_menu.add(rumps.MenuItem(t("menu.noSaved")))
            def save_and_sync(_):
                save_account()
                cli_menu_action("sync")(None)
            app.menu.clear()
            app.menu.update([
                switch_menu,
                rumps.MenuItem(t("menu.addIncognito"),
                               callback=lambda _: cli_login("incognito-login-worker.mjs")),
                rumps.MenuItem(t("menu.saveCurrent"), callback=save_and_sync),
                *unified_cli_menus(snapshot),
                None,
                rumps.MenuItem(t("menu.exit"), callback=lambda _: rumps.quit_application()),
            ])
            return
    app.menu.clear()
    app.menu.update(
        [
            switch_menu,
            rumps.MenuItem(t("menu.save"), callback=lambda _: save_account()),
            rumps.MenuItem(t("menu.export"), callback=lambda _: export_accounts_ui()),
            rumps.MenuItem(t("menu.import"), callback=lambda _: import_accounts_ui()),
            rumps.MenuItem(t("menu.openConfig"), callback=lambda _: open_config()),
            rumps.MenuItem(t("menu.reload"), callback=lambda _: reload_config()),
            language_menu(),
            None,
            rumps.MenuItem(t("menu.exit"), callback=lambda _: rumps.quit_application()),
        ]
    )


def _hide_dock_icon():
    """Remove only the Dock icon, after the status icon has been created.

    Starting as LSUIElement / Accessory from the beginning leaves the status icon
    window height at 0 on macOS 26, so it does not show in the menu bar.
    """
    import ctypes

    carbon = ctypes.CDLL("/System/Library/Frameworks/Carbon.framework/Carbon")

    class ProcessSerialNumber(ctypes.Structure):
        _fields_ = [
            ("highLongOfPSN", ctypes.c_uint32),
            ("lowLongOfPSN", ctypes.c_uint32),
        ]

    psn = ProcessSerialNumber(0, 2)  # kCurrentProcess
    # kProcessTransformToUIElementApplication = 4
    carbon.TransformProcessType(ctypes.byref(psn), ctypes.c_uint32(4))


def _apply_status_button(nsapp):
    """macOS 10.10+ draws the status icon on the button, not on the status item."""
    item = getattr(nsapp, "nsstatusitem", None)
    if item is None:
        return
    image = nsapp._app.get("_icon_nsimage")
    if image is not None:
        try:
            image.setTemplate_(True)
            image.setSize_((MENU_BAR_ICON_PT, MENU_BAR_ICON_PT))
        except Exception:
            pass
    try:
        button = item.button()
    except Exception:
        button = None
    if button is None or image is None:
        return
    button.setImage_(image)
    try:
        button.setImageScaling_(3)  # NSImageScaleProportionallyUpOrDown
    except Exception:
        pass
    button.setTitle_("")
    try:
        button.setToolTip_(t("app.name"))
    except Exception:
        pass


def _install_menubar_compat():
    """Wrap only rumps' Python methods. Replacing ObjC methods recurses."""
    global _menubar_compat_installed
    if _menubar_compat_installed or rumps is None:
        return
    import rumps.rumps as core

    def initializeStatusBar(self):
        from AppKit import NSStatusBar, NSVariableStatusItemLength

        _pin_status_item_position()
        bar = NSStatusBar.systemStatusBar()
        item = bar.statusItemWithLength_(NSVariableStatusItemLength)
        self.nsstatusitem = item
        try:
            item.setAutosaveName_(STATUS_ITEM_AUTOSAVE)
            item.setVisible_(True)
        except Exception:
            pass
        try:
            item.setHighlightMode_(True)
        except Exception:
            pass
        self.setStatusBarIcon()
        self.setStatusBarTitle()
        mainmenu = self._app["_menu"]
        quit_button = self._app["_quit_button"]
        if quit_button is not None:
            quit_button.set_callback(rumps.quit_application)
            mainmenu.add(quit_button)
        item.setMenu_(mainmenu._menu)
        _apply_status_button(self)

    def agShowStatusItem_(self, _timer):
        # Create only after the run loop has started. Created earlier, the status window height stays 0.
        old = getattr(self, "nsstatusitem", None)
        if old is not None:
            try:
                window = old.button().window()
                height = window.frame().size.height if window is not None else 0
            except Exception:
                height = 0
            if height > 1:
                _apply_status_button(self)
                return
            try:
                from AppKit import NSStatusBar

                NSStatusBar.systemStatusBar().removeStatusItem_(old)
            except Exception:
                pass
            self.nsstatusitem = None
        self.initializeStatusBar()

    orig_launch = core.NSApp.applicationDidFinishLaunching_

    def applicationDidFinishLaunching_(self, notification):
        orig_launch(self, notification)
        self.agShowStatusItem_(None)
        _hide_dock_icon()
        try:
            prepare_notifications()
        except Exception as e:
            _log_notify("prepare: %s" % e)
        # Make sure once more that the icon is still there after leaving the Dock.
        rumps.Timer(lambda sender: (sender.stop(), self.agShowStatusItem_(None)), 0.3).start()

    orig_icon = core.NSApp.setStatusBarIcon
    orig_title = core.NSApp.setStatusBarTitle

    def setStatusBarIcon(self):
        orig_icon(self)
        _apply_status_button(self)

    def setStatusBarTitle(self):
        orig_title(self)
        _apply_status_button(self)

    core.NSApp.initializeStatusBar = initializeStatusBar
    core.NSApp.agShowStatusItem_ = agShowStatusItem_
    core.NSApp.applicationDidFinishLaunching_ = applicationDidFinishLaunching_
    core.NSApp.setStatusBarIcon = setStatusBarIcon
    core.NSApp.setStatusBarTitle = setStatusBarTitle
    _menubar_compat_installed = True


def _menu_bar_image(path):
    """Redraw the source at menu bar size. As a template it appears white like the other menu bar buttons."""
    from AppKit import (
        NSCompositingOperationSourceOver,
        NSImage,
        NSMakeRect,
        NSZeroRect,
    )

    src = NSImage.alloc().initWithContentsOfFile_(path)
    if src is None:
        return None
    side = MENU_BAR_ICON_PT
    image = NSImage.alloc().initWithSize_((side, side))
    image.lockFocus()
    try:
        src.drawInRect_fromRect_operation_fraction_(
            NSMakeRect(0, 0, side, side),
            NSZeroRect,
            NSCompositingOperationSourceOver,
            1.0,
        )
    finally:
        image.unlockFocus()
    image.setTemplate_(True)
    image.setSize_((side, side))
    return image


def _use_menu_bar_icon(app):
    path = icon_path()
    if not os.path.isfile(path):
        return
    image = _menu_bar_image(path)
    if image is None:
        return
    app._icon = path
    app._icon_nsimage = image
    app._template = False


def _pin_status_item_position():
    """Place it near the clock only the first time. A position the user moved it to is not overwritten."""
    from Foundation import NSUserDefaults

    defaults = NSUserDefaults.standardUserDefaults()
    key = "NSStatusItem Preferred Position " + STATUS_ITEM_AUTOSAVE
    if defaults.objectForKey_(key) is None:
        defaults.setInteger_forKey_(STATUS_ITEM_POSITION, key)
        defaults.synchronize()


def _run_menu_bar_loop(app, **options):
    """Same as rumps.App.run, but without activateIgnoringOtherApps, which brings it into the Dock."""
    import rumps.rumps as core
    from AppKit import NSApplication
    from PyObjCTools import AppHelper

    dont_change = object()
    debug = options.get("debug", dont_change)
    if debug is not dont_change:
        core.debug_mode(debug)

    nsapplication = NSApplication.sharedApplication()
    # The Dock icon is removed in _hide_dock_icon() after the status icon is created.
    # Switching to Accessory here would make the status icon window height 0.
    _use_menu_bar_icon(app)
    app._nsapp = core.NSApp.alloc().init()
    app._nsapp._app = app.__dict__
    nsapplication.setDelegate_(app._nsapp)
    # Opening NSUserNotificationCenter makes this bundle a legacy client, and
    # UNUserNotificationCenter notifications are then dropped without a banner.

    setattr(core.App, "*app_instance", app)
    timer = button = None
    for timer in getattr(core.timer, "*timers", []):
        timer.start()
    for button in getattr(core.clicked, "*buttons", []):
        button(app)
    del timer, button

    AppHelper.installMachInterrupt()
    core.events.before_start.emit()
    AppHelper.runEventLoop()


class TrayApp(rumps.App if rumps is not None else object):
    def __init__(self):
        icon = icon_path() if os.path.isfile(icon_path()) else None
        super().__init__(APP_NAME, icon=icon, template=True, quit_button=None)
        rebuild_menu(self)
        if cli_node():
            self._cli_quota_timer = rumps.Timer(lambda _: refresh_cli_usage() if _automatic_quota else None, 300)
            self._cli_quota_timer.start()
            self._cli_countdown_timer = rumps.Timer(lambda _: update_cli_countdowns(self), 60)
            self._cli_countdown_timer.start()

    def run(self, **options):
        _install_menubar_compat()
        _run_menu_bar_loop(self, **options)


def acquire_single_instance():
    """False if already running. The lock file FD is held until the process exits."""
    global _lock_fd
    if fcntl is None:
        return True
    lock_dir = os.path.join(home_dir(), "Library", "Application Support", LOCK_NAME)
    os.makedirs(lock_dir, exist_ok=True)
    _lock_fd = open(os.path.join(lock_dir, ".lock"), "w")
    try:
        fcntl.flock(_lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def main():
    if rumps is None:
        print(t("main.needRumps"), file=sys.stderr)
        print("  python3 -m venv macos/.venv && macos/.venv/bin/pip install -r macos/requirements.txt", file=sys.stderr)
        return 1
    if sys.platform != "darwin":
        print(t("main.macOnly"), file=sys.stderr)
        return 2
    if not acquire_single_instance():
        try:
            rumps.alert(
                t("app.name"),
                t("main.alreadyRunning"),
            )
        except Exception:
            pass
        return 0
    global APP
    load_language()
    APP = TrayApp()
    APP.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
