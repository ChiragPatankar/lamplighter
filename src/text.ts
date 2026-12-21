/** "1 file", "3 files": a count with its noun. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** True for the characters `\s` matches in a regular expression (and `String.prototype.trim` removes). */
export function isWhitespace(char: string): boolean {
  return char.trim() === '';
}

/** `text` without the run of characters at its start that `drop` accepts. */
export function trimStartWhere(text: string, drop: (char: string) => boolean): string {
  let start = 0;
  while (start < text.length && drop(text[start])) {
    start += 1;
  }
  return text.slice(start);
}

/** `text` without the run of characters at its end that `drop` accepts. */
export function trimEndWhere(text: string, drop: (char: string) => boolean): string {
  let end = text.length;
  while (end > 0 && drop(text[end - 1])) {
    end -= 1;
  }
  return text.slice(0, end);
}
