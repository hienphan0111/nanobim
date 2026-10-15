const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string, text: string): string =>
  useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
const stamp = (): string =>
  paint("90", new Date().toISOString().slice(11, 19));

export const log = {
  info: (msg: string): void => console.log(`${stamp()} ${msg}`),
  ok: (msg: string): void => console.log(`${stamp()} ${paint("32", "OK  ")} ${msg}`),
  warn: (msg: string): void =>
    console.warn(`${stamp()} ${paint("33", "WARN")} ${msg}`),
  error: (msg: string): void =>
    console.error(`${stamp()} ${paint("31", "FAIL")} ${msg}`),
  stage: (title: string): void =>
    console.log(`\n${paint("1;36", `== ${title} ==`)}`),
  dim: (msg: string): void => console.log(paint("90", msg)),
  table: (rows: string[][]): void => {
    if (rows.length === 0) return;
    const widths = rows[0]!.map((_, col) =>
      Math.max(...rows.map((r) => (r[col] ?? "").length)),
    );
    for (const [i, row] of rows.entries()) {
      const line = row
        .map((cellText, col) => cellText.padEnd(widths[col] ?? cellText.length))
        .join("  ");
      console.log(`  ${i === 0 ? paint("1", line) : line}`);
    }
  },
};
