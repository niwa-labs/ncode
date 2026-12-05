---
name: windows-tool-bootstrap
description: >-
  Make skill scripts run on Windows: ensure Git Bash is available, detect and
  install the command line tools they need (python, jq, poppler and similar),
  and invoke bash scripts from PowerShell. Use when a skill script fails on
  Windows because a tool is missing or bash cannot be found.
descriptions:
  zh-Hans: 让技能脚本在 Windows 上跑起来：确认 Git Bash、检测并安装所需命令行工具、从 PowerShell 调 bash 脚本。
---

# Windows tool bootstrap

- Windows runs skill scripts through Git Bash. Confirm it is installed and on
  PATH before diagnosing anything else; without it every bash-based skill
  fails the same way.
- Detect before installing. Report which tools are present, which are missing,
  and which version each skill actually needs.
- Install only what the failing skill needs, and tell the user what will be
  installed and where before running an installer.
- Prefer the package manager the machine already has. Do not mix installers
  for the same tool.
- Invoke a bash script from PowerShell by calling bash with the script path,
  and pass arguments through unchanged. Quote paths that contain spaces.
- After installing, re-run the check that failed and report the result rather
  than assuming success.
- Report a tool that cannot be installed, with the reason, instead of leaving
  the skill half-working.
- Write everything shown to the user in the language the user is using.
