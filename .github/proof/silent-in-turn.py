#!/usr/bin/env python3
"""Local OpenClaw dist patch: port of the upstream PR openclaw/openclaw#220765 (commit 92e04c5dc).

For releases from 2026.12.20. It replaces silent-stable.py, which is the earlier variant of
the PR for 2026.12.16; never apply both. Drop this patch when a release contains #220765 or
#224697.

What it does for Claude CLI runs through the anthropic plugin: the "## Silent Replies" block
and the two Messaging lines that depend on the silence mode leave the system prompt and travel with the
turn (inside the relocatable runtime facts), and the session binding hashes only the
persistent extra system prompt. So user turns, wakes, sessions_send and scheduled turns share
one system prompt and one binding, and the prompt cache survives. Other runtimes are unchanged.

Edits (all or nothing; every pattern must match exactly once):
  helpers-*               H  forward silentRepliesInRuntimeFacts to the prompt builder
  prepare.runtime-*       B  binding hash of the persistent part when the turn part is separate
                          P  set silentRepliesInRuntimeFacts for Claude CLI + plugin transport
  system-prompt-config-*  S  no Silent Replies section in the system prompt
                          L  one renderer for the two Messaging lines, used by M and R
                          M  Messaging section without these lines
                          R  these lines and Silent Replies at the end of the runtime facts

Usage: silent-in-turn.py [--check] [DIST_DIR]
Exit: 0 patched/already patched, 1 pattern not found or not patched, 2 error.
"""
import glob, os, re, shutil, sys, time

MARK = "/*local-patch:silent-in-turn*/"
BACKUP_DIR = os.path.expanduser("~/.openclaw/backups/local-patches")
V = r"[\w$]+"


class Mismatch(Exception):
    pass


def one(pattern, s, name):
    found = list(re.finditer(pattern, s, re.S))
    if len(found) != 1:
        raise Mismatch(f"PATTERN {name} {'NOT FOUND' if not found else 'AMBIGUOUS'}")
    return found[0]


def splice(s, m, group, text):
    return s[:m.start(group)] + text + s[m.end(group):]


def patch_helpers(s):
    m = one(rf"silentReplyPromptMode:({V})\.silentReplyPromptMode,()ownerNumbers:", s, "H")
    return splice(s, m, 2, f"silentRepliesInRuntimeFacts:{m[1]}.silentRepliesInRuntimeFacts,{MARK}")


def patch_prepare(s):
    # Names are per build; take each one from the statement that defines or already uses it.
    split = one(rf"const ({V})=splitExtraSystemPrompt\({V}\);", s, "B split")[1]
    backend = one(rf"const ({V})=resolveCliBackendConfig\(", s, "B backend")[1]
    target = one(rf"const ({V})=resolveCliExecutionTarget\(", s, "P target")[1]
    hook = one(rf"({V})=await resolvePromptBuildHookResult\(", s, "P hook")[1]
    one(rf"deliveryGuidance:{V},hookResult:{re.escape(hook)},", s, "P hook use")
    m = one(rf"hashCliSessionText\((({V})\?\.extraSystemPromptStatic\?\?{V}\.extraSystemPromptStatic\?\?({V}))\)", s, "B")
    s = splice(s, m, 1, f"{MARK}{split}.turn&&canTransportSystemPrompt({backend}.config)?{m[3]}:({m[1]})")
    m = one(rf"silentReplyPromptMode:{V}\.silentReplyPromptMode,()runtimeChannel:", s, "P")
    return splice(s, m, 1, f"silentRepliesInRuntimeFacts:{backend}.id===`claude-cli`&&{target}.kind===`plugin`"
                           f"&&!{hook}?.systemPrompt?.trim(),{MARK}")


def patch_system_prompt(s):
    mode, params = one(rf"const ({V})=resolveSilentReplyPromptMode\(({V})\);", s, "S mode").groups()
    flag = f"{params}.silentRepliesInRuntimeFacts===true"
    m = one(rf"silent_replies:\(\)=>((!{V})&&{re.escape(mode)}!==`none`&&(\[`## Silent Replies`,.*?\])),exec_approval:", s, "S")
    silent, full = m[1], m[2]
    s = splice(s, m, 1, f"{MARK}!({flag})&&{silent}")
    m = one(rf"messaging:\(\)=>buildMessagingSection\((\{{[^{{}}]*silentReplyPromptMode:{re.escape(mode)}()\}})\)", s, "M")
    call = m[1]
    s = splice(s, m, 2, f",silenceLinesWithTurn:{flag}{MARK}")
    m = one(rf"`\$\{{{V}\?buildSessionRuntimeLine\([^`]*?\}}()\$\{{SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END\}}`", s, "R")
    lines = f"{full}&&buildMessagingSection({call}).length>0&&localSilenceLines({call})"
    s = splice(s, m, 1, f"${{{flag}?[joinPromptLines([{lines},{silent}])].filter(Boolean).map(e=>`\\n`+e).join(``):``{MARK}}}")
    # The renderer: move both literals out of buildMessagingSection, so there is one copy of each.
    m = one(rf"function buildMessagingSection\(({V})\)\{{.*?const ({V})=({V})\|\|\1\.silentReplyPromptMode===`none`;"
            rf"const ({V})=\2\?(`- When a completion event asks[^`]*`):(`- When a completion event asks[^`]*`);"
            rf"return\[`## Messaging`,.*?:\[\],(\4),.*?,(\2\?``:(`- After a visible (?:\\.|[^`\\])*`)),", s, "L")
    arg, mute = m[1], m[2]
    start = m.start()
    cuts = [
        (m.start(8), m.end(8), f"{arg}.silenceLinesWithTurn?``:{m[4]}[1]"),
        (m.start(7), m.end(7), f"{arg}.silenceLinesWithTurn?``:{m[4]}[0]"),
        (m.start(5) - len(f"{mute}?"), m.end(6), f"localSilenceLines({arg})"),
        (start, start, f"function localSilenceLines(e){{const t=e.sourceReplyDeliveryMode===`message_tool_only`||e.silentReplyPromptMode===`none`;"
                       f"return[t?{m[5]}:{m[6]},t||!e.availableTools.has(`message`)?``:{m[9]}]}}{MARK}"),
    ]
    for begin, end, text in cuts:
        s = s[:begin] + text + s[end:]
    return s


TARGETS = (
    ("helpers-*.mjs", "function buildCliAgentSystemPrompt(", patch_helpers, 1),
    ("prepare.runtime-*.mjs", "function prepareCliRunContextWithinReadFence(", patch_prepare, 2),
    ("system-prompt-config-*.mjs", "function buildMessagingSection(", patch_system_prompt, 4),
)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    unknown = [a for a in sys.argv[1:] if a.startswith("--") and a != "--check"]
    if unknown:
        print(f"unknown option {unknown[0]}")
        return 2
    check = "--check" in sys.argv
    dist = args[0] if args else os.path.expanduser("~/.openclaw/git-install/openclaw/dist")
    if not os.path.isdir(dist):
        print(f"no such directory: {dist}")
        return 2
    for f in glob.glob(os.path.join(dist, "*.mjs")):
        with open(f, encoding="utf-8") as i:
            if "/*local-patch:silent-stable-upstream*/" in i.read():
                print(f"OLD VARIANT PRESENT (silent-stable.py): {f} - restore its backup first")
                return 1
    rc, todo = 0, []
    for glob_pat, anchor, fn, marks in TARGETS:
        files = []
        for f in glob.glob(os.path.join(dist, glob_pat)):
            with open(f, encoding="utf-8") as i:
                s = i.read()
            if anchor in s:
                files.append((f, s))
        if len(files) != 1:
            print(f"PATTERN NOT FOUND ({glob_pat}): {len(files)} files with {anchor} - upstream changed (fix merged?)")
            rc = 1
            continue
        f, s = files[0]
        if s.count(MARK) == marks:
            print(f"OK already patched: {f}")
        elif MARK in s:
            print(f"PARTLY PATCHED: {f}")
            rc = 1
        elif "silentRepliesInRuntimeFacts" in s:
            print(f"UPSTREAM FIX PRESENT: {f} - drop this patch")
            rc = 1
        else:
            try:
                new = fn(s)
            except Mismatch as e:
                print(f"{e}: {f} - upstream changed (fix merged?)")
                rc = 1
                continue
            if new.count(MARK) != marks:
                print(f"INTERNAL: {new.count(MARK)} marks instead of {marks}: {f}")
                rc = 1
            elif check:
                print(f"NOT PATCHED: {f}")
                rc = 1
            else:
                todo.append((f, new))
    if rc or not todo:
        if todo:
            print("nothing written: another target failed")
        return rc
    os.makedirs(BACKUP_DIR, exist_ok=True)
    stamp = time.strftime("%Y%m%d%H%M%S")
    for f, new in todo:
        shutil.copy2(f, os.path.join(BACKUP_DIR, f"{os.path.basename(f)}.bak-{stamp}"))
        tmp = f + ".tmp-silent"
        with open(tmp, "w", encoding="utf-8") as o:
            o.write(new)
        shutil.copymode(f, tmp)
        os.replace(tmp, f)
        print(f"PATCHED: {f} (backup {BACKUP_DIR}/{os.path.basename(f)}.bak-{stamp})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
