#!/usr/bin/env python3
"""Local OpenClaw dist patch: keep the CLI prompt cache stable between user turns and wakes.

Same goal as the upstream PR openclaw/openclaw#220765 (issue #216875), but this is
its earlier variant (head 62c144bfc). Since 24.12.2026 the PR (head eff6bad90) keeps
main's silentReplyPromptMode and sends the silence guidance with the Claude CLI turn
instead. When a release contains that fix or #224697, drop this patch, do not port it
blindly: edit A would bring Silent Replies back to every turn. Edits A and B are in
get-reply-run-context (get-reply-*.mjs), C is in session-preparation
(agent-command-*.mjs):

A) silent-stable-upstream: the per-turn Conversation Behavior block
   (sessionStableConversationContext) switched silentReplyPromptMode to `none`
   on user turns, while wakes/heartbeats keep `generic`. The toggle rewrites the
   system prompt and busts the prompt cache. Drop only that term; internal
   channel / result-required / message_tool_only still give `none`.
   (v1 patched resolveSilentReplyPromptMode; replaced 13.12 11:25.)

B) binding-persistent: cliSessionBindingFacts.extraSystemPromptStatic hashed the
   conversation block and exec hint, which now ride beside the turn and which
   system-event turns do not carry. The fingerprint differed between a DM and a
   wake, so the warm claude process restarted on every switch. Bind only the
   persistent part (GroupSystemPrompt). Verified live 13.12: DM and wake share one
   fingerprint, the wake reuses the warm process.

C) agent-command-mode (24.12, PR commit 62c144bfc): sessions_send, internal-system and
   scheduled turns in a chat forced `none` whenever they carried the conversation
   prompt. With A, user turns are `generic`, so those turns would toggle the prompt.
   Leave the mode unset; result-required turns still get `none` in attempt-run-params.

Usage: silent-stable.py [--check] [DIST_DIR]
Exit: 0 patched/already patched, 1 pattern not found or not patched, 2 error.
"""
import glob, os, re, shutil, sys, time

MARK_A = "/*local-patch:silent-stable-upstream*/"
PAT_A = re.compile(
    r"(\w+===`result-required`\|\|)(\w+)\|\|(\w+===`message_tool_only`\?`none`:`generic`)")
MARK_B = "/*local-patch:binding-persistent*/"
# J=[turnContext,persistent].filter(Boolean);const fe=turnContext?{start:0,text:turnContext}:...
PAT_B_PERSIST = re.compile(
    r"=\[(\w+),(\w+)\]\.filter\(Boolean\);const \w+=\1\?\{start:0,text:\1\}:void 0;")
PAT_B_BIND = re.compile(r"\{extraSystemPromptStatic:(\w+),")
MARK_C = "/*local-patch:agent-command-mode*/"
# {...opts,extraSystemPrompt:e,...conversationPrompt?{silentReplyPromptMode:`none`}:{},extraSystemPromptTurnContext:
PAT_C = re.compile(
    r"(extraSystemPrompt:[\w$]+,)\.\.\.[\w$]+\?\{silentReplyPromptMode:`none`\}:\{\},(extraSystemPromptTurnContext:)")
BACKUP_DIR = os.path.expanduser("~/.openclaw/backups/local-patches")

args = [a for a in sys.argv[1:] if not a.startswith("--")]
check = "--check" in sys.argv
dist = args[0] if args else os.path.expanduser("~/.openclaw/git-install/openclaw/dist")
files = [f for f in glob.glob(os.path.join(dist, "get-reply-*.mjs"))
         if "`result-required`" in open(f, encoding="utf-8").read()]
if not files:
    print(f"no get-reply-*.mjs with result-required in {dist}"); sys.exit(2)
files_c = [f for f in glob.glob(os.path.join(dist, "agent-command-*.mjs"))
           if "extraSystemPromptTurnContext:" in open(f, encoding="utf-8").read()]


def patch_a(s):
    """Return (new_s, status). status: ok|patched|notfound|ambiguous."""
    if MARK_A in s:
        return s, "ok"
    m = list(PAT_A.finditer(s))
    if not m:
        return s, "notfound"
    if len(m) != 1:
        return s, "ambiguous"
    return PAT_A.sub(lambda x: x.group(1) + MARK_A + x.group(3), s, count=1), "patched"


def patch_b(s):
    if MARK_B in s:
        return s, "ok"
    m = list(PAT_B_PERSIST.finditer(s))
    if not m:
        return s, "notfound"
    if len(m) != 1:
        return s, "ambiguous"
    persistent = m[0].group(2)
    window = s[m[0].end():m[0].end() + 400]
    b = list(PAT_B_BIND.finditer(window))
    if len(b) != 1:
        return s, "notfound" if not b else "ambiguous"
    if b[0].group(1) == persistent:
        return s, "ok"  # upstream already binds only the persistent part
    start = m[0].end() + b[0].start()
    end = m[0].end() + b[0].end()
    new = s[:start] + "{extraSystemPromptStatic:" + persistent + MARK_B + "," + s[end:]
    return new, "patched"


def patch_c(s):
    if MARK_C in s:
        return s, "ok"
    m = list(PAT_C.finditer(s))
    if not m:
        return s, "notfound"
    if len(m) != 1:
        return s, "ambiguous"
    return PAT_C.sub(lambda x: x.group(1) + MARK_C + x.group(2), s, count=1), "patched"


rc = 0
hits = {"A": 0, "B": 0, "C": 0}
GET_REPLY = (("A", patch_a), ("B", patch_b))
for f, edits in [(f, GET_REPLY) for f in files] + [(f, (("C", patch_c),)) for f in files_c]:
    s = open(f, encoding="utf-8").read()
    new = s
    changed = []
    for name, fn in edits:
        new, st = fn(new)
        if st == "notfound":
            continue
        hits[name] += 1
        if st == "ambiguous":
            print(f"PATTERN {name} AMBIGUOUS: {f}"); rc = 1
        elif st == "ok":
            print(f"OK {name} already patched: {f}")
        elif check:
            print(f"NOT PATCHED {name}: {f}"); rc = 1
        else:
            changed.append(name)
    if changed and not check and new != s:
        os.makedirs(BACKUP_DIR, exist_ok=True)
        bak = os.path.join(BACKUP_DIR,
                           os.path.basename(f) + ".bak-" + time.strftime("%Y%m%d%H%M%S"))
        shutil.copy2(f, bak)
        tmp = f + ".tmp-silent"
        with open(tmp, "w", encoding="utf-8") as o:
            o.write(new)
        shutil.copymode(f, tmp)
        os.replace(tmp, f)
        print(f"PATCHED {'+'.join(changed)}: {f} (backup {bak})")
for name, n in hits.items():
    if n == 0:
        print(f"PATTERN NOT FOUND ({name}): upstream changed (fix merged?) - check "
              + ("session-preparation" if name == "C" else "get-reply-run-context"))
        rc = 1
sys.exit(rc)
