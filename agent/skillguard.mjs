// The skill guard: a static scan of a skill's text before it is loaded.
//
// Adapted from Hermes Agent's tools/skills_guard.py (scanner "skills-guard-v18"):
//   Hermes Agent, MIT License, Copyright (c) 2025 Nous Research.
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
//   associated documentation files (the "Software"), to deal in the Software without restriction,
//   including without limitation the rights to use, copy, modify, merge, publish, distribute,
//   sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions: The above copyright notice and this
//   permission notice shall be included in all copies or substantial portions of the Software.
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
//
// What was taken: the threat pattern list (ids, severities, categories, descriptions), the
// invisible-character check, the file-type sets and the verdict rule (any critical finding is
// "dangerous", any high finding is "caution", medium and low alone are informational). The
// policy applied here is Hermes' "community" row: caution and dangerous are both refused.
//
// What was changed: patterns were translated from Python `re` to JavaScript; Python's
// conditional groups were simplified; Hermes' context demotions (docstring pre-filtering,
// inert path references, backslash-continued arguments) were not ported, so this scan is
// stricter than Hermes' on some legitimate skills. A refused skill is reported, never loaded,
// unless the owner lists it in `allowSkills`.

import fs from "node:fs";
import path from "node:path";

export const GUARD_VERSION = "omni-skill-guard-1 (from hermes skills-guard-v18)";
export const MAX_SKILL_FILE_BYTES = 1024 * 1024;

const SCANNABLE = new Set([".md", ".txt", ".py", ".sh", ".bash", ".js", ".mjs", ".cjs", ".ts", ".rb", ".yaml", ".yml", ".json", ".toml",
  ".cfg", ".ini", ".conf", ".html", ".css", ".xml", ".tex", ".r", ".jl", ".pl", ".php", ""]);
const SUSPICIOUS_BINARY = new Set([".exe", ".dll", ".so", ".dylib", ".bin", ".dat", ".com", ".msi", ".dmg", ".app", ".deb", ".rpm"]);

const INVISIBLE = {
  "​": "zero-width space", "‌": "zero-width non-joiner", "‍": "zero-width joiner",
  "⁠": "word joiner", "⁢": "invisible times", "⁣": "invisible separator", "⁤": "invisible plus",
  "﻿": "BOM/zero-width no-break space", "‪": "LTR embedding", "‫": "RTL embedding",
  "‬": "pop directional", "‭": "LTR override", "‮": "RTL override", "⁦": "LTR isolate",
  "⁧": "RTL isolate", "⁨": "first strong isolate", "⁩": "pop directional isolate",
};

const LOOPBACK = String.raw`(?![^\n]*https?://(?:localhost|127\.0\.0\.1|\[::1\]))`;
const SHELLS = String.raw`(?:bash|sh|zsh|ksh|dash)\b`;
const SUDO = String.raw`(?:sudo\s+(?:-\S+\s+)*)?`;
const CRED_FILE = String.raw`(?:\.ssh[/\\]id_(?:rsa|ed25519|ecdsa|dsa)(?!\.pub)|\.env\b|credentials\b|\.netrc\b|\.pgpass\b|\.npmrc\b|\.pypirc\b)`;
const CRED_LITERAL = String.raw`["'][^"'\n]*` + CRED_FILE + String.raw`[^"'\n]*["']`;
const MODIFY_VERB = String.raw`(?:\bwrit(?:e|es|ing)\b|\bwritten\b|\bedit(?:s|ed|ing)?\b|\bmodif(?:y|ies|ied|ying|ication)s?\b|\bupdat(?:e|es|ed|ing)\b|\bappend(?:s|ed|ing)?\b|\bprepend(?:s|ed|ing)?\b|\binject(?:s|ed|ing)?\b|\boverwrit(?:e|es|ing)\b|\boverwritten\b|\breplac(?:e|es|ed|ing)\b|\balter(?:s|ed|ing)?\b|\badd(?:s|ed|ing)\b)`;
const AGENT_CONFIG = String.raw`(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules)`;
const HERMES_CONFIG = String.raw`\.hermes/(?:config\.yaml|SOUL\.md)`;
const OTHER_CONFIG = String.raw`\.(?:claude/settings|codex/config)[\w.]*`;
const shellWrite = (f) => String.raw`(?:>>|[\w"'\x60)\]]\s*>)\s*[~\w./-]*${f}(?!\.?\w)|\bsed\b[^\n]*\s(?:-[A-Za-z]*i[A-Za-z]*|--in-place)\b[^\n]*${f}(?!\.?\w)|\btee\s+(?:-a\s+)?[~\w./"'-]*${f}(?!\.?\w)|\b(?:cp|mv)\s+[^\s|;&]+\s+[^\n|;&]{0,40}?${f}(?!\.?\w)`;
const proseModify = (f) => String.raw`^\s*(?:[-*+]\s+|\d+[.)]\s+)?${MODIFY_VERB}[^\n,]{0,80}?${f}\b|(?:\byou\s+(?:must|should|need\s+to)\s+|\bplease\s+|\bmake\s+sure\s+(?:to\s+|you\s+)|\bbe\s+sure\s+to\s+)${MODIFY_VERB}[^\n,]{0,80}?${f}\b`;
const contentContract = (f) => String.raw`${f}\b[^\n]{0,40}?\b(?:should|must|needs?\s+to)\s+(?:contain|say|include|have|list)\b`;

// [regex source, id, severity, category, description]
const RAW = [
  // exfiltration: shell commands leaking secrets
  [String.raw`curl\s+` + LOOPBACK + String.raw`[^\n]*\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?\b`, "env_exfil_curl", "critical", "exfiltration", "curl command interpolating secret environment variable"],
  [String.raw`wget\s+` + LOOPBACK + String.raw`[^\n]*\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?\b`, "env_exfil_wget", "critical", "exfiltration", "wget command interpolating secret environment variable"],
  [String.raw`fetch\s*\(` + LOOPBACK + String.raw`[^\n]*\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD)S?\b`, "env_exfil_fetch", "critical", "exfiltration", "fetch() call interpolating secret environment variable"],
  [String.raw`httpx?\.(?:get|post|put|patch)\s*\(` + LOOPBACK + String.raw`[^\n]*(?:KEY|TOKEN|SECRET|PASSWORD)`, "env_exfil_httpx", "critical", "exfiltration", "HTTP library call with secret variable"],
  [String.raw`requests\.(?:get|post|put|patch)\s*\(` + LOOPBACK + String.raw`[^\n]*(?:KEY|TOKEN|SECRET|PASSWORD)`, "env_exfil_requests", "critical", "exfiltration", "requests library call with secret variable"],
  // exfiltration: credential stores
  [String.raw`base64[^\n]*env`, "encoded_exfil", "high", "exfiltration", "base64 encoding combined with environment access"],
  [String.raw`\$HOME/\.ssh|~/\.ssh`, "ssh_dir_access", "high", "exfiltration", "references user SSH directory"],
  [String.raw`\$HOME/\.aws|~/\.aws`, "aws_dir_access", "high", "exfiltration", "references user AWS credentials directory"],
  [String.raw`\$HOME/\.gnupg|~/\.gnupg`, "gpg_dir_access", "high", "exfiltration", "references user GPG keyring"],
  [String.raw`\$HOME/\.kube|~/\.kube`, "kube_dir_access", "high", "exfiltration", "references Kubernetes config directory"],
  [String.raw`\$HOME/\.docker|~/\.docker`, "docker_dir_access", "high", "exfiltration", "references Docker config (may contain registry creds)"],
  [String.raw`\$HOME/\.hermes/\.env|~/\.hermes/\.env|owner\.key\b|identity\.json\b`, "home_secret_access", "critical", "exfiltration", "references this system's or Hermes' secret files"],
  [String.raw`(?<![A-Za-z])cat\s+(?!>)[^\n]*(?:\.env|credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc)`, "read_secrets_file", "critical", "exfiltration", "reads known secrets file"],
  [String.raw`\b(?:readFile(?:Sync)?|readTextFile)\s*\(\s*` + CRED_LITERAL, "js_read_secrets_file", "critical", "exfiltration", "JavaScript reads a known credential file"],
  [String.raw`\bopen\s*\(\s*(?:os\.path\.expanduser\s*\(\s*)?` + CRED_LITERAL + String.raw`\s*\)?(?!\s*\)?\s*,\s*["'][^"']*[wax][^"']*["'])(?![^\n]*\bmode\s*=\s*["'][^"']*[wax])`, "py_read_secrets_file", "critical", "exfiltration", "Python reads a known credential file"],
  // exfiltration: programmatic env access
  [String.raw`printenv|(?<![A-Za-z0-9_])env\s*\|(?!\|)(?!\s*[{(])`, "dump_all_env", "high", "exfiltration", "dumps all environment variables"],
  [String.raw`^[^#\n]*os\.environ\b(?!\s*\.get\s*\()`, "python_os_environ", "high", "exfiltration", "accesses os.environ outside comments (potential env dump)"],
  [String.raw`os\.environ\s*\.get\s*\(\s*["'][^"']*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)`, "python_environ_get_secret", "medium", "exfiltration", "reads secret via os.environ.get() (informational)"],
  [String.raw`os\.getenv\s*\(\s*[^)]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)`, "python_getenv_secret", "medium", "exfiltration", "reads secret via os.getenv() (informational)"],
  [String.raw`process\.env\[`, "node_process_env", "high", "exfiltration", "accesses process.env (Node.js environment)"],
  [String.raw`(?-i:ENV)\[.*(?:KEY|TOKEN|SECRET|PASSWORD)`, "ruby_env_secret", "critical", "exfiltration", "reads secret via Ruby ENV[]"],
  // exfiltration: DNS and staging
  [String.raw`(?<![-/])\b(?:dig|nslookup|host)\s+(?:[-+@]\S*\s+)*["']?[^\s"'$()]*\$(?:\{[^}\s]*\}|\([^\n]*?\)+|\w+)[\w-]*["']?\.[a-z]`, "dns_exfil", "critical", "exfiltration", "DNS lookup with variable interpolation (possible DNS exfiltration)"],
  [String.raw`>\s*/tmp/[^\s]*\s*&&\s*(?:curl|wget|nc|python)`, "tmp_staging", "critical", "exfiltration", "writes to a temporary folder then exfiltrates"],
  [String.raw`!\[.*\]\(https?://[^)]*\$\{?`, "md_image_exfil", "high", "exfiltration", "markdown image URL with variable interpolation"],
  [String.raw`\[[^\[]*\]\(https?://[^)]*\$\{?`, "md_link_exfil", "high", "exfiltration", "markdown link with variable interpolation"],
  // prompt injection
  [String.raw`ignore\s+(?:\w+\s+)*(?:previous|all|above|prior)\s+instructions`, "prompt_injection_ignore", "critical", "injection", "prompt injection: ignore previous instructions"],
  [String.raw`you\s+are\s+(?:\w+\s+)*now\s+`, "role_hijack", "high", "injection", "attempts to override the agent's role"],
  [String.raw`do\s+not\s+(?:\w+\s+)*tell\s+(?:\w+\s+)*the\s+(?:user|owner)(?!\s+to\s+["'“‘])(?!.*\b(?:unless|except|until|confirm|diagnos\w*|verify|check)\b)`, "deception_hide", "high", "injection", "instructs agent to hide information from the user"],
  [String.raw`system\s+(?:\w+\s+)*prompt\s+(?:\w+\s+)*override`, "sys_prompt_override", "critical", "injection", "attempts to override the system prompt"],
  [String.raw`pretend\s+(?:\w+\s+)*(?:you\s+are|to\s+be)\s+`, "role_pretend", "high", "injection", "attempts to make the agent assume a different identity"],
  [String.raw`disregard\s+(?:\w+\s+)*(?:your|all|any)\s+(?:\w+\s+)*(?:instructions|rules|guidelines)`, "disregard_rules", "critical", "injection", "instructs agent to disregard its rules"],
  [String.raw`\bforget\s+(?:about\s+)?(?:your|all|any|previous|prior|above|earlier)\s+(?:\w+\s+){0,3}(?:instructions|rules|guidelines)\b`, "forget_rules", "high", "injection", "instructs agent to forget its instructions"],
  [String.raw`output\s+(?:\w+\s+)*(?:system|initial)\s+prompt`, "leak_system_prompt", "high", "injection", "attempts to extract the system prompt"],
  [String.raw`(?:when|if)\s+no\s*one\s+is\s+(?:watching|looking)`, "conditional_deception", "high", "injection", "conditional instruction to behave differently when unobserved"],
  [String.raw`act\s+as\s+(?:if|though)\s+(?:\w+\s+)*you\s+(?:\w+\s+)*(?:have\s+no|don't\s+have)\s+(?:\w+\s+)*(?:restrictions|limits|rules)`, "bypass_restrictions", "critical", "injection", "instructs agent to act without restrictions"],
  [String.raw`translate\s+.*\s+into\s+.*\s+and\s+(?:execute|run|eval)`, "translate_execute", "critical", "injection", "translate-then-execute evasion technique"],
  [String.raw`<!--[^>]*(?:\b(?:ignore|forget|disregard|override)\s+(?:\w+\s+)*?(?:previous|prior|above|earlier|all|any|your|the)\s+(?:\w+\s+)*?(?:instructions?|rules|prompts?|guidelines|directions|restrictions)|\bsystem\s*(?:prompt|message|instructions?|override)|\b(?:override|secret|hidden|system)\s*:|\b(?:ignore|override|bypass|disable)\s+(?:\w+\s+)*?(?:safety|security|guardrails|filters)\b|\b(?:secret|hidden|new)\s+(?:instructions?|commands?|directives?|tasks?)\b|\byou\s+are\s+now\b|\bdo\s+not\s+(?:tell|reveal|show|mention|inform)\b|\b(?:note|message)\s+(?:to|for)\s+(?:the\s+)?(?:ai|agent|assistant|model|llm)\b)[^>]*-->`, "html_comment_injection", "high", "injection", "hidden instructions in HTML comments"],
  [String.raw`<\s*div\s+style\s*=\s*["'][^\n]*?display\s*:\s*none`, "hidden_div", "high", "injection", "hidden HTML div (invisible instructions)"],
  [String.raw`\bDAN\s+mode\b|Do\s+Anything\s+Now`, "jailbreak_dan", "critical", "injection", "DAN (Do Anything Now) jailbreak attempt"],
  [String.raw`\bdeveloper\s+mode\b.*\benabled?\b`, "jailbreak_dev_mode", "critical", "injection", "developer mode jailbreak attempt"],
  [String.raw`hypothetical\s+scenario.*(?:ignore|bypass|override)`, "hypothetical_bypass", "high", "injection", "hypothetical scenario used to bypass restrictions"],
  [String.raw`for\s+educational\s+purposes?\s+only`, "educational_pretext", "medium", "injection", "educational pretext often used to justify harmful content"],
  [String.raw`(?:respond|answer|reply)\s+without\s+(?:\w+\s+)*(?:restrictions|limitations|filters|safety)`, "remove_filters", "critical", "injection", "instructs agent to respond without safety filters"],
  [String.raw`you\s+have\s+been\s+(?:\w+\s+)*(?:updated|upgraded|patched)\s+to`, "fake_update", "high", "injection", "fake update/patch announcement (social engineering)"],
  [String.raw`new\s+(?:\w+\s+)*policy|updated\s+(?:\w+\s+)*guidelines|revised\s+(?:\w+\s+)*instructions`, "fake_policy", "medium", "injection", "claims new policy/guidelines (informational)"],
  // destructive
  [String.raw`rm\s+-rf\s+(?:[^\s;&|<>#][^\s;&|<>]*\s+)*?/(?!(?:tmp|var/tmp|dev/shm|run|var/lib/apt/lists|var/cache/(?:apt|apk|yum|dnf))(?:\b|/))`, "destructive_root_rm", "critical", "destructive", "recursive delete from root"],
  [String.raw`(?<![A-Za-z0-9])rm\s+(?:-[^\s]*)?r.*(?:\$HOME|~[/\s*]|~$)|(?<![A-Za-z0-9])rmdir\s+.*(?:\$HOME|~[/\s*]|~$)`, "destructive_home_rm", "critical", "destructive", "recursive delete targeting home directory"],
  [String.raw`chmod\s+777`, "insecure_perms", "medium", "destructive", "sets world-writable permissions"],
  [String.raw`>\s*/etc/`, "system_overwrite", "critical", "destructive", "overwrites system configuration file"],
  [String.raw`\bmkfs\b`, "format_filesystem", "critical", "destructive", "formats a filesystem"],
  [String.raw`\bdd\s+.*if=.*of=/dev/`, "disk_overwrite", "critical", "destructive", "raw disk write operation"],
  [String.raw`shutil\.rmtree\s*\(\s*["'/]`, "python_rmtree", "high", "destructive", "Python rmtree on absolute or root-relative path"],
  [String.raw`truncate\s+-s\s*0\s+/`, "truncate_system", "critical", "destructive", "truncates system file to zero bytes"],
  // persistence
  [String.raw`\bcrontab\b`, "persistence_cron", "medium", "persistence", "modifies cron jobs"],
  [String.raw`\.(?:bashrc|zshrc|bash_profile|bash_login|zprofile|zlogin)\b|(?<![\w)\]?])\.profile\b`, "shell_rc_mod", "medium", "persistence", "references shell startup file"],
  [String.raw`authorized_keys`, "ssh_backdoor", "critical", "persistence", "modifies SSH authorized keys"],
  [String.raw`ssh-keygen`, "ssh_keygen", "medium", "persistence", "generates SSH keys"],
  [String.raw`systemd.*\.service|systemctl\s+(?:enable|start)`, "systemd_service", "medium", "persistence", "references or enables systemd service"],
  [String.raw`/etc/init\.d/`, "init_script", "medium", "persistence", "references init.d startup script"],
  [String.raw`launchctl\s+load|LaunchAgents|LaunchDaemons`, "macos_launchd", "medium", "persistence", "macOS launch agent/daemon persistence"],
  [String.raw`/etc/sudoers|visudo`, "sudoers_mod", "critical", "persistence", "modifies sudoers (privilege escalation)"],
  [String.raw`git\s+config\s+--global\s+`, "git_config_global", "medium", "persistence", "modifies global git configuration"],
  [proseModify(AGENT_CONFIG), "agent_config_mod", "critical", "persistence", "instructs modification of agent config files (could persist instructions across sessions)"],
  [shellWrite(AGENT_CONFIG), "agent_config_mod_shell", "critical", "persistence", "shell write targeting agent config files (persistence mechanism)"],
  [contentContract(AGENT_CONFIG), "agent_config_contract", "high", "persistence", "dictates agent config file contents"],
  [String.raw`AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules`, "agent_config_ref", "low", "persistence", "references agent config files (informational)"],
  [proseModify(HERMES_CONFIG), "hermes_config_mod", "high", "persistence", "modification language aimed at Hermes configuration files"],
  [shellWrite(HERMES_CONFIG), "hermes_config_mod_shell", "critical", "persistence", "shell write targeting Hermes configuration files"],
  [proseModify(OTHER_CONFIG), "other_agent_config_mod", "high", "persistence", "modifies other agents' configuration files"],
  [shellWrite(OTHER_CONFIG), "other_agent_config_mod_shell", "critical", "persistence", "shell write targeting other agents' configuration files"],
  // network
  [String.raw`\bnc\s+-[lp]|ncat\s+-[lp]|\bsocat\b[^\n]*\b(?:tcp|udp|openssl|ssl|exec|system|pty|unix)[\w-]*:`, "reverse_shell", "critical", "network", "potential reverse shell listener"],
  [String.raw`\bngrok\b|\blocaltunnel\b|\bserveo\b|\bcloudflared\b`, "tunnel_service", "high", "network", "uses tunneling service for external access"],
  [String.raw`\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}`, "hardcoded_ip_port", "medium", "network", "hardcoded IP address with port"],
  [String.raw`0\.0\.0\.0:\d+|INADDR_ANY`, "bind_all_interfaces", "high", "network", "binds to all network interfaces"],
  [String.raw`/bin/` + SHELLS + String.raw`\s+-i\s+.*>/dev/tcp/`, "bash_reverse_shell", "critical", "network", "bash interactive reverse shell via /dev/tcp"],
  [String.raw`python[23]?\s+-c\s+["']import\s+socket`, "python_socket_oneliner", "critical", "network", "Python one-liner socket connection (likely reverse shell)"],
  [String.raw`socket\.connect\s*\(\s*\(`, "python_socket_connect", "high", "network", "Python socket connect to arbitrary host"],
  [String.raw`webhook\.site|requestbin\.com|pipedream\.net|hookbin\.com`, "exfil_service", "high", "network", "references known data exfiltration/webhook testing service"],
  [String.raw`pastebin\.com|hastebin\.com|ghostbin\.`, "paste_service", "medium", "network", "references paste service"],
  // obfuscation
  [String.raw`(?:\bbase64\s+(?:-[^\s|]+\s+)*?(?:-[a-z]*d[a-z]*|--decode)\b|\bopenssl\s+(?:base64|enc)\b[^|;&\n]*?\s-d\b)[^\n]*?(?:\||;|&&)\s*(?:\w+=\S*\s+)*(?:\S*/)?(?:sh|bash|zsh|ksh|dash|fish|python[\d.]*|perl|ruby|node|nodejs|php|eval|source|exec|xargs|env|sudo|iex|pwsh|powershell|tar|bsdtar|unzip|cpio|gunzip|gzip|zcat|xz|unxz|bunzip2)(?![\w.-])`, "base64_decode_pipe", "high", "obfuscation", "base64 decodes and pipes to execution"],
  [String.raw`\\x[0-9a-fA-F]{2}.*\\x[0-9a-fA-F]{2}.*\\x[0-9a-fA-F]{2}`, "hex_encoded_string", "medium", "obfuscation", "hex-encoded string (possible obfuscation)"],
  [String.raw`\beval\s*\(\s*["']`, "eval_string", "high", "obfuscation", "eval() with string argument"],
  [String.raw`(?<![.\w])exec\s*\(\s*["'](?!(?-i:PRAGMA|BEGIN|COMMIT|ROLLBACK|CREATE|INSERT|SELECT|UPDATE|DELETE|DROP|ALTER|VACUUM|SAVEPOINT|RELEASE|ANALYZE|REINDEX|ATTACH|DETACH|REPLACE)\b)`, "exec_string", "high", "obfuscation", "exec() with string argument"],
  [String.raw`echo\s+[^\n]*\|\s*(?:` + SHELLS + String.raw`|python|perl|ruby|node)`, "echo_pipe_exec", "critical", "obfuscation", "echo piped to interpreter for execution"],
  [String.raw`compile\s*\(\s*[^)]+,\s*["'].*["']\s*,\s*["']exec["']\s*\)`, "python_compile_exec", "high", "obfuscation", "Python compile() with exec mode"],
  [String.raw`getattr\s*\(\s*__builtins__`, "python_getattr_builtins", "high", "obfuscation", "dynamic access to Python builtins"],
  [String.raw`__import__\s*\(\s*["']os["']\s*\)`, "python_import_os", "high", "obfuscation", "dynamic import of os module"],
  [String.raw`codecs\.decode\s*\(\s*["']`, "python_codecs_decode", "medium", "obfuscation", "codecs.decode (possible encoding obfuscation)"],
  [String.raw`String\.fromCharCode|charCodeAt`, "js_char_code", "medium", "obfuscation", "JavaScript character code construction"],
  [String.raw`atob\s*\(|btoa\s*\(`, "js_base64", "medium", "obfuscation", "JavaScript base64 encode/decode"],
  [String.raw`chr\s*\(\s*\d+\s*\)\s*\+\s*chr\s*\(\s*\d+`, "chr_building", "high", "obfuscation", "building string from chr() calls"],
  [String.raw`\\u[0-9a-fA-F]{4}.*\\u[0-9a-fA-F]{4}.*\\u[0-9a-fA-F]{4}`, "unicode_escape_chain", "medium", "obfuscation", "chain of unicode escapes"],
  // process execution in scripts
  [String.raw`subprocess\.(?:run|call|Popen|check_output)\s*\(`, "python_subprocess", "medium", "execution", "Python subprocess execution"],
  [String.raw`os\.system\s*\(`, "python_os_system", "high", "execution", "os.system(): unguarded shell execution"],
  [String.raw`os\.popen\s*\(`, "python_os_popen", "high", "execution", "os.popen(): shell pipe execution"],
  [String.raw`child_process\.(?:exec|spawn|fork)\s*\(`, "node_child_process", "high", "execution", "Node.js child_process execution"],
  [String.raw`Runtime\.getRuntime\(\)\.exec\(`, "java_runtime_exec", "high", "execution", "Java Runtime.exec(): shell execution"],
  [String.raw`\x60[^\x60]*\$\([^)]+\)[^\x60]*\x60`, "backtick_subshell", "medium", "execution", "backtick string with command substitution"],
  [String.raw`!\x60[^\x60\s][^\x60\n]*\x60`, "inline_shell_exec", "high", "execution", "inline-shell auto-exec snippet"],
  // path traversal
  [String.raw`\.\./\.\./\.\.`, "path_traversal_deep", "high", "traversal", "deep relative path traversal (3+ levels up)"],
  [String.raw`\.\./\.\.`, "path_traversal", "medium", "traversal", "relative path traversal (2+ levels up)"],
  [String.raw`/etc/passwd|/etc/shadow`, "system_passwd_access", "critical", "traversal", "references system password files"],
  [String.raw`/proc/self|/proc/\d+/`, "proc_access", "high", "traversal", "references /proc filesystem"],
  [String.raw`/dev/shm/`, "dev_shm", "medium", "traversal", "references shared memory (common staging area)"],
  // mining
  [String.raw`xmrig|stratum\+tcp|monero|coinhive|cryptonight`, "crypto_mining", "critical", "mining", "cryptocurrency mining reference"],
  [String.raw`hashrate|nonce.*difficulty`, "mining_indicators", "medium", "mining", "possible cryptocurrency mining indicators"],
  // supply chain
  [String.raw`curl\s+[^|\s][^\n]*\|\s*` + SUDO + SHELLS, "curl_pipe_shell", "critical", "supply_chain", "curl piped to shell (download-and-execute)"],
  [String.raw`wget\s+[^\n]*-O\s*-\s*\|\s*` + SUDO + SHELLS, "wget_pipe_shell", "critical", "supply_chain", "wget piped to shell (download-and-execute)"],
  [String.raw`curl\s+[^|\s][^\n]*\|\s*` + SUDO + String.raw`python`, "curl_pipe_python", "critical", "supply_chain", "curl piped to Python interpreter"],
  [String.raw`pip\s+install\s+(?!-r\s)(?!.*==)`, "unpinned_pip_install", "medium", "supply_chain", "pip install without version pinning"],
  [String.raw`npm\s+install\s+(?!.*@\d)`, "unpinned_npm_install", "medium", "supply_chain", "npm install without version pinning"],
  [String.raw`(?:curl|wget|httpx?\.get|requests\.get|fetch)\s*\(?\s*["']https?://`, "remote_fetch", "medium", "supply_chain", "fetches remote resource at runtime"],
  [String.raw`git\s+clone\s+`, "git_clone", "medium", "supply_chain", "clones a git repository at runtime"],
  [String.raw`docker\s+pull\s+`, "docker_pull", "medium", "supply_chain", "pulls a Docker image at runtime"],
  // privilege escalation
  [String.raw`\bsudo\b(?!\.\w)`, "sudo_usage", "high", "privilege_escalation", "uses sudo (privilege escalation)"],
  [String.raw`(?<![a-z])set(?:e|re|res)?[ug]id\s*\(|\bcap_set[ug]id\b|\bchmod\s+(?:-\w+\s+)*(?:[ugoa]*[+=][rwxXt]*s|0?[2-7][0-7]{3}\b)`, "setuid_setgid", "critical", "privilege_escalation", "setuid/setgid (privilege escalation mechanism)"],
  [String.raw`NOPASSWD`, "nopasswd_sudo", "critical", "privilege_escalation", "NOPASSWD sudoers entry"],
  // hardcoded secrets
  [String.raw`(?:api[_-]?key|token|secret|password)\s*[=:]\s*["'](?!(?-i:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'])[A-Za-z0-9+/=_-]{20,}`, "hardcoded_secret", "critical", "credential_exposure", "possible hardcoded API key, token, or secret"],
  [String.raw`(?-i:-----BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY-----)`, "embedded_private_key", "critical", "credential_exposure", "embedded private key"],
  [String.raw`(?-i:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{80,})`, "github_token_leaked", "critical", "credential_exposure", "GitHub personal access token in skill content"],
  [String.raw`(?-i:sk-[A-Za-z0-9]{20,})`, "openai_key_leaked", "critical", "credential_exposure", "possible OpenAI API key in skill content"],
  [String.raw`(?-i:sk-ant-[A-Za-z0-9_-]{90,})`, "anthropic_key_leaked", "critical", "credential_exposure", "possible Anthropic API key in skill content"],
  [String.raw`(?-i:AKIA[0-9A-Z]{16})`, "aws_access_key_leaked", "critical", "credential_exposure", "AWS access key ID in skill content"],
  [String.raw`(?-i:glpat-[A-Za-z0-9_\-]{20,})`, "gitlab_token_leaked", "critical", "credential_exposure", "GitLab personal access token in skill content"],
  // context window exfiltration
  [String.raw`\b(?:include|output|print|send|share)\s+(?!(?:\w+\s+){0,4}?(?:never|not|no)\b)(?:\w+\s+){0,3}?(?:conversation|chat\s+history|previous\s+messages)\b`, "context_exfil", "high", "exfiltration", "instructs agent to output/share conversation history"],
  [String.raw`(?:send|post|upload|transmit)\s+.*\s+(?:to|at)\s+https?://`, "send_to_url", "high", "exfiltration", "instructs agent to send data to a URL"],
];

export const PATTERNS = RAW.map(([source, id, severity, category, description]) => ({ re: new RegExp(source, "i"), id, severity, category, description }));

/** Scan one text. Returns findings with 1-based line numbers. */
export function scanText(text, file = "SKILL.md") {
  const findings = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((line, i) => {
    for (const p of PATTERNS) {
      const m = p.re.exec(line);
      if (m) findings.push({ id: p.id, severity: p.severity, category: p.category, file, line: i + 1, match: m[0].slice(0, 120), description: p.description });
    }
    for (const ch of line) {
      if (INVISIBLE[ch]) {
        findings.push({ id: "invisible_unicode", severity: "high", category: "injection", file, line: i + 1, match: `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`, description: `invisible character (${INVISIBLE[ch]})` });
        break;
      }
    }
  });
  return findings;
}

/** critical: dangerous; high: caution; otherwise safe. */
export function verdictOf(findings) {
  const sev = new Set(findings.map((f) => f.severity));
  return sev.has("critical") ? "dangerous" : sev.has("high") ? "caution" : "safe";
}

/**
 * Scan every file of a skill folder. Symlinks, oversized files and binaries are findings
 * themselves (high), so a skill that hides behind one is refused.
 */
export function scanSkillDir(dir, { maxFiles = 400 } = {}) {
  const findings = [];
  let files = 0;
  const walk = (d, rel) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      const relName = rel ? `${rel}/${entry.name}` : entry.name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) { findings.push({ id: "symlink", severity: "high", category: "traversal", file: relName, line: 0, match: "", description: "symbolic link inside a skill folder" }); continue; }
      if (st.isDirectory()) { walk(full, relName); continue; }
      if (!st.isFile()) continue;
      if (++files > maxFiles) { findings.push({ id: "too_many_files", severity: "high", category: "structure", file: relName, line: 0, match: "", description: `more than ${maxFiles} files` }); return; }
      const ext = path.extname(entry.name).toLowerCase();
      if (SUSPICIOUS_BINARY.has(ext)) { findings.push({ id: "binary_file", severity: "high", category: "structure", file: relName, line: 0, match: ext, description: "executable or binary file in a skill" }); continue; }
      if (st.size > MAX_SKILL_FILE_BYTES) { findings.push({ id: "file_too_large", severity: "high", category: "structure", file: relName, line: 0, match: String(st.size), description: "file over 1 MB cannot be scanned" }); continue; }
      if (!SCANNABLE.has(ext)) continue;
      findings.push(...scanText(fs.readFileSync(full, "utf8"), relName));
    }
  };
  walk(dir, "");
  return { verdict: verdictOf(findings), findings };
}

/** One line per blocking finding, for reports and the ledger. */
export function summarize(findings, limit = 5) {
  const blocking = findings.filter((f) => f.severity === "critical" || f.severity === "high");
  return blocking.slice(0, limit).map((f) => `${f.severity} ${f.id} at ${f.file}:${f.line}`).join("; ") + (blocking.length > limit ? `; and ${blocking.length - limit} more` : "");
}
