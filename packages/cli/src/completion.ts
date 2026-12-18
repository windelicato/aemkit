import { GLOBAL_OPTIONS, type Command } from "./framework.js";

export const SHELLS = ["bash", "zsh", "fish", "powershell"] as const;
export type Shell = (typeof SHELLS)[number];

interface Tables {
  /** Command words typed so far -> words that can follow. */
  children: Map<string, string[]>;
  /** Full command (or "" for none) -> its long options, global ones included. */
  options: Map<string, string[]>;
}

function tables(commands: Command[]): Tables {
  const kids = new Map<string, Set<string>>();
  const options = new Map<string, string[]>();
  const globals = Object.keys(GLOBAL_OPTIONS).map((o) => `--${o}`);
  for (const c of commands) {
    for (let i = 0; i < c.path.length; i++) {
      const key = c.path.slice(0, i).join(" ");
      (kids.get(key) ?? kids.set(key, new Set()).get(key)!).add(c.path[i]!);
    }
    options.set(c.path.join(" "), [
      ...new Set([...Object.keys(c.options ?? {}).map((o) => `--${o}`), ...globals, "--help"]),
    ]);
  }
  options.set("", [...new Set([...globals, "--help", "--version"])]);
  return {
    children: new Map([...kids].map(([k, v]) => [k, [...v].sort()])),
    options,
  };
}

/** Single-quote for POSIX shells. The inputs are our own command names, but stay safe anyway. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function bash(t: Tables): string {
  const kids = [...t.children]
    .map(([k, v]) => `    ${sq(k)}) cands=${sq(v.join(" "))} ;;`)
    .join("\n");
  const opts = [...t.options]
    .map(([k, v]) => `    ${sq(k)}) cands=${sq(v.join(" "))} ;;`)
    .join("\n");
  return `# bash completion for aem. Install: aem completion bash > ~/.local/share/bash-completion/completions/aem
_aem() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" path="" w i cands=""
  for ((i = 1; i < COMP_CWORD; i++)); do
    w="\${COMP_WORDS[i]}"
    case "$w" in -*) ;; *) path="$path $w" ;; esac
  done
  path="\${path# }"
  if [[ "$cur" == -* ]]; then
    case "$path" in
${opts}
    *) cands='--json --quiet --verbose --cwd --config --env --yes --help' ;;
    esac
  else
    case "$path" in
${kids}
    esac
  fi
  if [[ -n "$cands" ]]; then
    COMPREPLY=($(compgen -W "$cands" -- "$cur"))
  else
    COMPREPLY=($(compgen -f -- "$cur"))
  fi
}
complete -o default -F _aem aem
`;
}

function zsh(t: Tables): string {
  return `# zsh completion for aem. Install: aem completion zsh > "\${fpath[1]}/_aem"  (or add: source <(aem completion zsh))
autoload -U +X bashcompinit && bashcompinit
${bash(t)}`;
}

function fish(t: Tables): string {
  const lines = [
    "# fish completion for aem. Install: aem completion fish > ~/.config/fish/completions/aem.fish",
  ];
  for (const [k, v] of t.children) {
    const cond =
      k === ""
        ? "not __fish_seen_subcommand_from " +
          [...new Set([...t.children.values()].flat())].join(" ")
        : `__fish_seen_subcommand_from ${k.split(" ").pop()}`;
    for (const w of v) {
      lines.push(`complete -c aem -f -n ${sq(cond)} -a ${sq(w)}`);
    }
  }
  for (const o of t.options.get("") ?? []) {
    lines.push(`complete -c aem -l ${o.slice(2)}`);
  }
  return lines.join("\n") + "\n";
}

function powershell(t: Tables): string {
  const kids = [...t.children]
    .map(([k, v]) => `  '${k}' = @(${v.map((x) => `'${x}'`).join(", ")})`)
    .join("\n");
  const opts = [...t.options]
    .map(([k, v]) => `  '${k}' = @(${v.map((x) => `'${x}'`).join(", ")})`)
    .join("\n");
  return `# PowerShell completion for aem. Install: aem completion powershell | Out-String | Invoke-Expression  (add to $PROFILE)
$script:aemChildren = @{
${kids}
}
$script:aemOptions = @{
${opts}
}
Register-ArgumentCompleter -Native -CommandName aem -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $words = @($commandAst.CommandElements | Select-Object -Skip 1 | ForEach-Object { $_.ToString() })
  if ($wordToComplete -ne '' -and $words.Count -gt 0) { $words = $words[0..($words.Count - 2)] }
  $path = ($words | Where-Object { $_ -notlike '-*' }) -join ' '
  $cands = if ($wordToComplete -like '-*') { $script:aemOptions[$path] } else { $script:aemChildren[$path] }
  if (-not $cands) { $cands = $script:aemOptions[''] }
  $cands | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
}

export function completionScript(shell: Shell, commands: Command[]): string {
  const t = tables(commands);
  return { bash, zsh, fish, powershell }[shell](t);
}
