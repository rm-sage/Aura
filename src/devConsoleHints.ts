// Inline argument hints for the DevConsole prompt: while a command is being
// typed, the arguments still to come stay visible after the text, dimmed, and
// each one disappears as soon as its argument is started:
//
//   notifysend            ->  notifysend <count> [ms] [kind]
//   notifysend 4          ->  notifysend 4 [ms] [kind]
//   notifysend 4 500      ->  notifysend 4 500 [kind]
//
// Import-free on purpose (checked under node with hand-written cases, like
// skipWindows.ts); DevConsole.tsx only draws the string this returns.

export interface HintedCommand {
  name: string;
  /** "name <a> [b] [c]": every token after the name is one argument's placeholder. */
  usage: string;
  /** The placeholders still to show for the arguments typed so far, for a
   *  command whose arguments are not purely positional (`notifysend stop`
   *  takes nothing more; `notifysend 4 error` still takes `[ms]`). null
   *  falls back to the usage line by position. */
  remaining?: (args: string[]) => string[] | null;
}

/** The placeholders of a usage line, one per argument. */
export function usagePlaceholders(usage: string, name: string): string[] {
  const rest = usage.trim().toLowerCase().startsWith(name.toLowerCase())
    ? usage.trim().slice(name.length)
    : usage.trim();
  return rest.split(/\s+/).filter(Boolean);
}

/** The dimmed text to draw right after `input`, or "" for none. Shown only
 *  once the command name is typed in full; an argument counts as entered from
 *  its first character, so its placeholder goes the moment typing starts. */
export function argGhost(input: string, commands: readonly HintedCommand[]): string {
  const text = input.trimStart();
  if (text === "") return "";
  // The name ends at the first plain space, exactly where DevConsole's
  // executeCommand cuts it (a tab or no-break space stays part of the name,
  // so no hint promises a command that would not run).
  const cut = text.indexOf(" ");
  const name = (cut >= 0 ? text.slice(0, cut) : text).toLowerCase();
  const cmd = commands.find((c) => c.name === name);
  if (!cmd) return "";
  const args = (cut >= 0 ? text.slice(cut + 1) : "").split(/\s+/).filter(Boolean);
  const left = cmd.remaining?.(args) ?? usagePlaceholders(cmd.usage, cmd.name).slice(args.length);
  if (left.length === 0) return "";
  return (/\s$/.test(input) ? "" : " ") + left.join(" ");
}
