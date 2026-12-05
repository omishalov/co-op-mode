import { StringDecoder } from 'node:string_decoder';

/**
 * Turns what a command printed into text a web page can show. Programs written for a terminal mix in
 * instructions to it, such as colours and cursor moves; the page is not a terminal, so those are taken out.
 * A carriage return is kept: it means "start this line again", and the page acts on it.
 *
 * Output arrives in pieces cut at arbitrary bytes, so a character or an instruction split across two
 * pieces is held back until the rest of it arrives.
 */
export class ShellText {
  private decoder = new StringDecoder('utf8');
  private held = '';

  feed(chunk: Buffer): string {
    return this.clean(this.held + this.decoder.write(chunk));
  }

  /** Whatever was still being held when the command ended. */
  end(): string {
    const rest = this.held + this.decoder.end();
    this.held = '';
    // An instruction that never finished is dropped rather than shown as stray characters.
    return rest.replace(/\x1b[\s\S]*$/, '').replace(CONTROLS, '');
  }

  private clean(text: string): string {
    // An escape near the end may be the start of an instruction whose end has not arrived yet.
    const open = text.lastIndexOf('\x1b');
    if (open >= 0 && open > text.length - 64 && !COMPLETE.test(text.slice(open))) {
      this.held = text.slice(open);
      text = text.slice(0, open);
    } else {
      this.held = '';
    }
    return text.replace(INSTRUCTIONS, '').replace(CONTROLS, '');
  }
}

/** Colour and cursor instructions, window titles and links, and the two-character escapes. */
const INSTRUCTIONS = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[ -\/]*[0-~]/g;
/** One whole instruction at the start of the text. */
const COMPLETE = /^(?:\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[ -\/]*[0-Z\\^-~])/;
/** Everything below a space except tab, line feed and carriage return, plus delete. */
const CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
