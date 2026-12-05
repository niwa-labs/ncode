---
name: skill-management
description: >-
  Manage MiniMax Code skills at the file level: find where a skill lives, list
  and inspect installed skills, create, update, copy or delete skill files, and
  understand which skills an Agent can see. Use when the user asks to install,
  edit, move or remove a skill, or asks why a skill is missing.
descriptions:
  zh-Hans: 在文件层面管理 MiniMax Code 技能：定位技能目录、查看已装技能、新建、修改、复制、删除技能文件。
---

# Skill management

- A skill is a directory with a `SKILL.md` whose front matter carries its name
  and description, plus any reference files, scripts and assets it needs.
- Scope decides who sees a skill: the shared skills directory is visible to
  every Agent; an Agent's own skills directory is private to that Agent.
- The skills the current Agent can use are listed in the
  `<available_skills>` context block, and one is loaded with the `skill`
  tool. Read the block instead of scanning directories to answer what is
  available.
- Before creating a skill, check whether an existing one already covers the
  work; extending it keeps one source of truth per operation.
- A skill's description is how the model finds it. Write what it does and when
  to use it, in the third person, and keep it shorter than the body.
- Keep the body to flow and rules. Put long reference material in files the
  body points to, so loading the skill stays cheap.
- After creating or changing a skill, confirm it appears where you expect and
  that its files are where the body says they are.
- Write everything shown to the user in the language the user is using.
