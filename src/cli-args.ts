export interface CliOptions {
  base?: string;
  model?: string;
  help: boolean;
}

const VALUE_OPTIONS = ["--base", "--model"] as const;
type ValueOption = (typeof VALUE_OPTIONS)[number];

function missingValue(name: ValueOption): Error {
  return new Error(
    `Missing value for ${name}. Usage: npx nitpick [--base <ref>] [--model <name>]`
  );
}

/**
 * Parse the CLI flags. Both `--base main` and `--base=main` are accepted.
 * A flag with no value (`--base`, `--base=`, or `--base --model x`) is a
 * usage error: silently falling back to `git diff HEAD`, or treating the
 * next flag as the value, reviews the wrong diff without telling the user.
 */
export function parseCliOptions(args: string[]): CliOptions {
  const options: CliOptions = { help: false };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    for (const name of VALUE_OPTIONS) {
      if (arg === name) {
        const value = args[i + 1];
        if (!value || value.startsWith("-")) throw missingValue(name);
        options[name.slice(2) as "base" | "model"] = value;
        i++;
        break;
      }
      if (arg.startsWith(`${name}=`)) {
        const value = arg.slice(name.length + 1);
        if (!value) throw missingValue(name);
        options[name.slice(2) as "base" | "model"] = value;
        break;
      }
    }
  }

  return options;
}
